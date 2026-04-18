const {Server} = require("socket.io");
const EnttexDMX = require("enttec-open-dmx-usb");
const DMXDevice = EnttexDMX.EnttecOpenDMXUSBDevice;

let device;
(async () => {
    try {
        let first = await DMXDevice.getFirstAvailableDevice();
        device = new DMXDevice(first);
    } catch (e) {
        console.log("Couldn't connect to the DMX dongle.", e);
    }
})();

const io = new Server(8090, {
    cors: {
        origin: true,
        credentials: true,
    },
});

io.on("connection", socket => {
    socket.on("update", ({data, replace}) => {
        if (replace) {
            for (let i = 1; i <= 512; i++) {
                let val = Number(data[i]);
                if (val >= 0 && val <= 255) {
                    data[i] = val;
                } else {
                    if (data[i] !== undefined) {
                        console.log(`Channel ${i} out of bounds: ${data[i]}`);
                    }
                    data[i] = 0;
                }
            }
        }
        if (device) {
            device.setChannels(data);
        }
    });
});
