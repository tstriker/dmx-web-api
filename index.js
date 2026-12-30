// a dongle that stops draining leaves ready/write/setSignals pending instead of rejecting, and a
// pending write holds the tick loop's busy flag - the universe then goes quiet with nothing in the
// console. cap the wait so writeTick can tear the port down and reconnect instead
const WRITE_TIMEOUT = 2000;

// getPorts() hands every DMX instance the same SerialPort object, so a close started by one
// connector is still in flight for the next one - and open() and close() both throw while a close is
// running. track them by port so we can hold off instead of starting a second close
const _closingPorts = new Map();

function _closePort(port) {
    let closing = _closingPorts.get(port);

    if (!closing) {
        // close() throws synchronously on a port that's already closed rather than rejecting, so the
        // .catch() below never gets the chance to attach - start it inside a promise instead
        closing = Promise.resolve()
            .then(() => port.close())
            .catch(error => console.error(error))
            .finally(() => _closingPorts.delete(port));
        _closingPorts.set(port, closing);
    }

    return closing;
}

function _withTimeout(promise, label, timeout = WRITE_TIMEOUT) {
    let timer = null;
    return Promise.race([
        promise,
        new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeout}ms`)), timeout);
        }),
    ]).finally(() => clearTimeout(timer));
}

class Backend {
    label = "";
    init() {}
    onUpdate() {}
    sendSignal() {}
    close() {}
}

export class SerialBackend extends Backend {
    // serial uses the web serial API directly
    // https://developer.mozilla.org/en-US/docs/Web/API/Web_Serial_API
    constructor(port, writer) {
        super();
        this.port = port;
        this.writer = writer;
    }

    async _write(buffer) {
        await _withTimeout(this.writer.ready, "writer.ready");
        await _withTimeout(this.writer.write(buffer), "writer.write");
    }

    async _setBreak(on) {
        // the break signal marks the start of a DMX frame
        await _withTimeout(this.port.setSignals({break: on, requestToSend: false}), "port.setSignals");
    }
}

export class BufferedBackend extends SerialBackend {
    // a buffered interface that is very specific about its init message
    static type = "buffered";
    static label = "Buffered (pro version)";

    constructor(port, writer, minInterval = 25) {
        super(port, writer);
        this.same = 0;
        this.lastWriteAt = 0;
        // writer.write()/writer.ready on a buffered FTDI stack are fire-and-forget: 
        // write() resolves once the chunk is handed to the OS
        // and ready reflects the WritableStream's own queue, not the dongle. Neither waits for
        // bytes to clock out, so we throttle by wall-clock instead. Default 25ms = 40fps, the
        // DMX spec ceiling that Enttec Pro handles fine. Slower dongles
        // corrupt at that rate - pass a larger minInterval for those until it stays clean.
        this.minInterval = minInterval;
        // PERFORMANCE: Pre-allocate the buffer once to avoid creating new arrays on every frame.
        // The buffer includes the DMXking protocol header and footer.
        // [header(5), data(512), footer(1)]
        this.buffer = new Uint8Array(518);
        this.buffer[0] = 0x7e; // DMX Start Code
        this.buffer[1] = 0x06; // DMX Label
        this.buffer[2] = 0x01; // Data length LSB
        this.buffer[3] = 0x02; // Data length MSB (513)
        this.buffer[4] = 0x00; // DMX Start Code for data
        this.buffer[517] = 0xe7; // DMX End Code
    }

    onUpdate() {
        this.same = 0;
    }

    async sendSignal(data) {
        if (this.same > 3 || !this.writer) {
            return;
        }

        if (Date.now() - this.lastWriteAt < this.minInterval) {
            // wall-clock floor: the only reliable pacing we have. Drop frames that arrive
            // sooner than the dongle can physically drain, regardless of how fast we're ticked
            // or how eagerly the OS buffers writes. The latest data goes out on the next eligible
            // tick; the Pro dongle keeps re-emitting the last frame from its own buffer meanwhile.
            return;
        }
        this.lastWriteAt = Date.now();

        // This counter ensures the final state is sent multiple times to mitigate dropped frames.
        this.same += 1;

        // The DMX channel data is placed after the 5-byte header.
        this.buffer.set(data, 5);

        await this._write(this.buffer);
    }
}

export class DirectBackend extends SerialBackend {
    // just a dumb forwarder. one caveat is that you have to keep the tab visible or
    // otherwise chrome will spin down the timers and the lights will start flickering
    static type = "direct";
    static label = "Direct (open version)";

    constructor(port, writer) {
        super(port, writer);
        // The buffer includes the DMX start code (0x00).
        // [start_code(1), data(512)]
        this.buffer = new Uint8Array(513);
        this.buffer[0] = 0x00; // DMX Start Code for data
    }

    async sendSignal(data) {
        if (!this.port || !this.writer) {
            return; // Not ready yet.
        }

        // PERFORMANCE: Copy the DMX data into our pre-allocated buffer.
        // The data is placed after the 1-byte start code.
        this.buffer.set(data, 1);

        await this._setBreak(true);
        await this._setBreak(false);
        await this._write(this.buffer);
    }
}

export class DMX {
    static backends = [BufferedBackend, DirectBackend];

    constructor(connectorIdx, manualTicks, setIntervalFunction, minInterval) {
        this.port = null;
        this.data = new Uint8Array(512);
        this.writer = null;
        this.onTick = null;
        this._interval = null;
        this._retryAt = 0;
        this._busy = false;
        this.setIntervalFunction = setIntervalFunction || setInterval;
        // minimum ms between frames actually written to the dongle (buffered backend).
        // bump this up if a slow/clone dongle flickers or corrupts. undefined = backend default.
        this.minInterval = minInterval;

        // which connector are we connecting to in case if there are several
        // there is no meaningful way to tell them apart, so we just grab first/second/etc and the person running lights
        // can swap cables if the endpoints have suddenly flipped
        this.connectorIdx = connectorIdx || 0;
        this.manualTicks = manualTicks || false; // in case you'll be calling the sendLoop yourself

        this.backendClass = null;
        this.backend = null;
        this.connected = false;
        this.id = Math.round(Math.random() * 100000);
    }

    async _releasePort() {
        // the writer holds a lock on port.writable: close() rejects while it's held, and every later
        // getWriter() throws, so a writer dropped by reference alone strands the port for the life of
        // the page. release the lock first, and forget the handle either way - getPorts() hands us a
        // fresh one for the same device on the next attempt
        let writer = this.writer;
        let port = this.port;
        this.writer = null;
        this.port = null;
        this.backend = null;
        this.connected = false;

        if (writer) {
            try {
                writer.releaseLock();
            } catch (error) {
                console.error(error);
            }
        }

        if (port) {
            // deliberately not awaited: a close that never lands would strand the tick loop. connect()
            // watches _closingPorts and holds off on the port until this one settles
            _closePort(port);
        }
    }

    async _openPort(port) {
        try {
            await port.open({
                baudRate: 250000,
                dataBits: 8,
                stopBits: 2,
                parity: "none",
            });
        } catch (error) {
            if (error.name != "InvalidStateError") {
                // invalid state error is when the port is already open, which is fine by us - we still
                // want the writer below. anything else and there's nothing to talk to
                console.error(error);
                return;
            }
        }

        if (!port.writable) {
            // open() reported the port as already open, but one that is mid-close or being opened by
            // another connector has no writable stream yet. leave it alone and come back for it
            this._retryAt = Date.now() + 300;
            return;
        }

        this.port = port;
        try {
            this.writer = port.writable.getWriter();
        } catch (error) {
            // the stream is locked by a writer we failed to release. drop the port so the next
            // attempt starts from a clean handle
            console.error(error);
            this._retryAt = Date.now() + 300;
            await this._releasePort();
        }
    }

    async canAccess() {
        if (!navigator.serial) {
            // navigator serial is only present in chrome - do not explode in firefox etc
            return false;
        }
        const ports = await navigator.serial.getPorts();
        return ports.length > 0;
    }

    async connect(onTick, backendClass = null, askPermission = false) {
        // DMX class has an internal clock that makes sure we don't write to the DMX widget too often
        // to reduce off-sync between different clocks, pass in an onTick function that will be called when
        // the widget is ready for more data (on average at 40fps or so)
        // backendClass should be one of the backends. set askPemission to true when connection is initiated by the user
        if (!navigator.serial) {
            // navigator serial is only present in chrome - do not explode in firefox etc
            if (askPermission) {
                console.warn("Web Serial API not supported. Cannot enable DMX control.");
            }
            return false;
        }

        if (!this.writer) {
            const deviceCriteria = {filters: [{usbVendorId: 0x0403}]};
            let ports = await navigator.serial.getPorts(deviceCriteria);

            if ((!ports.length || ports.length <= this.connectorIdx) && askPermission) {
                await navigator.serial.requestPort(deviceCriteria);
                ports = await navigator.serial.getPorts(deviceCriteria);
            }

            if (ports[this.connectorIdx]) {
                let port = ports[this.connectorIdx];

                if (_closingPorts.has(port)) {
                    // a teardown is still closing this port and opening it now throws. leave the writer
                    // unset and have the tick loop come back once the close lands
                    this._retryAt = Date.now() + 300;
                } else {
                    await this._openPort(port);
                }
            }
        }

        this.onTick = onTick;
        this.backendClass = backendClass;
        if (this.backendClass) {
            this.backend = new this.backendClass(this.port, this.writer, this.minInterval);
        }

        if (!this.manualTicks) {
            if (!this._interval) {
                // Note: DMX protocol operates at max 44fps (but 40fps is safer as enttec pushes for that),
                // so best we can hope for is a frame every 25ms https://en.wikipedia.org/wiki/DMX512
                let ticker = this.tick.bind(this);
                // called detached, as the browser's setInterval throws "Illegal invocation" when invoked as our method
                let setIntervalFunction = this.setIntervalFunction;
                this._interval = setIntervalFunction(ticker, 25);
            }
        }
        return this.writer != null;
    }

    async writeTick() {
        if (this.writer && this.backend) {
            // if we are ready and we know who to send signals to
            try {
                await this.backend.sendSignal(this.data);
            } catch (error) {
                // Note: the failure message will appear in the logs a few times as we are not doing blocking requests
                // here and so we might try issuing a bunch of sendSignals before we catch up with the fact that
                // the dongle is gone. a try/catch rather than .catch() because a backend talking to a port that
                // has gone can throw on the way out instead of rejecting
                console.error(error);

                await this._releasePort();
                this._retryAt = Date.now();
            }
        }

        if (!this.writer && this._retryAt && Date.now() > this._retryAt) {
            // if we have lost writer and are not already in the middle of trying to connect
            // we don't ask for permission as we assume we had it before
            this._retryAt = 0;
            await this.connect(this.onTick, this.backendClass);

            if (!this.writer) {
                console.info("Reconnect failed. Retrying in 300ms.");
                this._retryAt = Date.now() + 300;
            }
        }
    }

    async tick() {
        if (this._busy) {
            return;
        }
        this._busy = true;

        try {
            let connected = Boolean(this.port?.connected);
            if (this.backend && connected != this.connected) {
                // trigger backend reset when connection changes
                // this affects buffered backend and fixes reconnect
                this.backend.onUpdate();
            }
            this.connected = connected;

            let doNotSend = false;
            if (this.onTick) {
                // call the callback - it might decide that we are not ready yet to talk to the dongle
                doNotSend = this.onTick(connected);
            }
            if (!doNotSend) {
                await this.writeTick();
            }
        } finally {
            this._busy = false;
        }
    }

    async update(data) {
        if (data instanceof Uint8Array) {
            // the passed in array is 1-indexed, so that we can do channels[1] = "red", instead of having to account
            // for 0-indexing. as a result we need to grab from the 1st position
            this.data.set(data.subarray(1, 513));
        } else {
            for (const [ch, val] of Object.entries(data)) {
                const chInt = Number(ch);
                const valInt = Number(val);

                if (chInt < 1 || chInt > 512) {
                    console.error(`Channel should be between 1 and 512. Received ${ch}`);
                } else if (valInt < 0 || valInt > 255) {
                    console.error(`Value should be between 0 and 255. Received channel: ${ch}, value: ${val}`);
                } else {
                    this.data[chInt - 1] = valInt;
                }
            }
        }

        if (this.backend) {
            this.backend.onUpdate(data);
        }
    }

    async disconnect() {
        await this._releasePort();
    }

    async close() {
        if (this._interval) {
            clearInterval(this._interval);
            this._interval = null;
        }
        await this.disconnect();
    }
}
