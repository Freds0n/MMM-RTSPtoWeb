Module.register("MMM-RTSPtoWeb", {
    video: null,
    pc: null,
    stream: null,
    connectTimeout: null,
    reconnectTimeout: null,
    pingInterval: null,
    attempt: 0,
    failures: 0,

    suspended: false,
    suspendedForUserPresence: false,

    defaults: {
        style: "width:100%;",
        token: "",
        url: "",
    },

    start: function () {
        if (this.data.hiddenOnStartup) {
            // Don't connect if module is going to be hidden
            this.suspended = true;
            return;
        }
        this.initializeRTCPeerConnection();
    },

    suspend: function () {
        this.suspended = true;
        this.closeConnection();
    },

    resume: function () {
        this.suspended = false;
        this.failures = 0;
        this.initializeRTCPeerConnection();
        this.updateDom();
    },

    getStyles: function () {
        return [this.name + ".css"];
    },

    getDom: function () {
        if (this.stream) {
            this.video = document.createElement("video");
            this.video.classList.add("rtw-video");
            this.video.autoplay = true;
            this.video.controls = false;
            this.video.volume = 1;
            this.video.muted = true;
            this.video.style = this.config.style;
            this.video.playsInline = true;
            this.video.srcObject = this.stream;

            const recover = () => {
                this.video.srcObject = this.stream;
                this.video.play();
            };
            this.video.onstalled = recover;
            this.video.onerror = recover;

            return this.video;
        }

        const error = document.createElement("div");
        error.classList.add("rtw-error", "small");
        error.innerHTML = "No data from stream";
        return error;
    },

    notificationReceived: function(notification, payload, sender) {
        // Handle USER_PRESENCE events from the MMM-PIR-sensor/similar modules
        if (notification === "USER_PRESENCE") {
            if (payload) {
                this.suspendedForUserPresence = false;
                if (this.suspended && !this.hidden) {
                    this.resume();
                }
                return;
            } else {
                this.suspendedForUserPresence = true;
                if (!this.suspended) {
                    this.suspend();
                }
            }
        }
    },

    socketNotificationReceived: async function (notification, payload) {
        // The attempt number is part of the identifier, so an answer can never
        // be applied to a different connection than the one that asked for it.
        if (!this.pc || notification !== `ANSWER_${this.offerIdentifier()}`) { return; }
        console.log(`${this.name} received answer for ${this.identifier}`);
        const pc = this.pc;
        try {
            await pc.setRemoteDescription({ type: "answer", sdp: atob(payload) });
        } catch (e) {
            // Also reached when the server replied with an error instead of an SDP
            console.warn(e);
            this.scheduleReconnect(pc, "invalid answer");
        }
    },

    offerIdentifier: function () {
        return `${this.identifier}_${this.attempt}`;
    },

    // Releases the current connection, if any. Handlers are detached first, so
    // closing a connection on purpose never triggers a reconnect.
    closeConnection: function () {
        clearTimeout(this.reconnectTimeout);
        clearTimeout(this.connectTimeout);
        clearInterval(this.pingInterval);
        const pc = this.pc;
        this.pc = null;
        if (pc) {
            pc.onconnectionstatechange = null;
            pc.ontrack = null;
            pc.onnegotiationneeded = null;
            pc.close();
        }
        if (this.stream) {
            this.stream.getTracks().forEach(track => track.stop());
            this.stream = null;
        }
        if (this.video) {
            this.video.srcObject = null;
        }
    },

    // Reconnects only if no video data arrives for 5 seconds.
    reconnectIfStalled: async function (pc) {
        const bytesReceived = async () => {
            let bytes = 0;
            (await pc.getStats()).forEach(report => {
                if (report.type === "inbound-rtp") { bytes += report.bytesReceived; }
            });
            return bytes;
        };
        const before = await bytesReceived();
        await new Promise(resolve => setTimeout(resolve, 5000));
        if (pc === this.pc && await bytesReceived() === before) {
            this.scheduleReconnect(pc, "no video data");
        }
    },

    // Replaces a broken connection by a single new one, after a growing delay.
    scheduleReconnect: function (pc, reason) {
        if (pc !== this.pc || this.suspended) { return; }  // Outdated connection or hidden module
        this.closeConnection();
        const delay = Math.min(2000 * 2 ** this.failures, 30000);
        this.failures++;
        console.log(`${this.name} ${this.identifier}: ${reason}, reconnecting in ${delay / 1000}s`);
        this.reconnectTimeout = setTimeout(() => this.initializeRTCPeerConnection(), delay);
    },

    async initializeRTCPeerConnection() {
        this.closeConnection();
        if (this.suspended) { return; }
        console.log(`${this.name} initializing connection for ${this.identifier}`);

        this.attempt++;
        const stream = this.stream = new MediaStream();
        const pc = this.pc = new RTCPeerConnection({
            iceServers: [
                {
                    urls: ["stun:stun.l.google.com:19302"],
                },
            ],
        });
        if (this.video) {
            this.video.srcObject = stream;
        }

        // Covers a server that is down or does not answer
        this.connectTimeout = setTimeout(() => this.scheduleReconnect(pc, "connection timed out"), 20000);

        pc.onconnectionstatechange = () => {
            if (pc.connectionState === "connected") {
                clearTimeout(this.connectTimeout);
                this.failures = 0;
            } else if (pc.connectionState === "failed" || pc.connectionState === "closed") {
                this.scheduleReconnect(pc, `connection ${pc.connectionState}`);
            }
        };

        pc.ontrack = (event) => {
            stream.addTrack(event.track);
        };

        // RTSPtoWeb v2 uses the pings to detect clients that are gone. v3 ignores
        // the channel, so it can close while the video keeps playing.
        const pingChannel = pc.createDataChannel("ping");
        pingChannel.onopen = () => {
            if (pc !== this.pc) { return; }
            this.pingInterval = setInterval(() => {
                try {
                    pingChannel.send("ping");
                } catch (e) {
                    console.warn(e);
                }
            }, 1000);
        };
        pingChannel.onclose = () => {
            if (pc !== this.pc) { return; }
            clearInterval(this.pingInterval);
            this.reconnectIfStalled(pc);
        };

        pc.onnegotiationneeded = async () => {
            try {
                await pc.setLocalDescription(await pc.createOffer());
            } catch (e) {
                console.warn(e);
                this.scheduleReconnect(pc, "creating the offer failed");
                return;
            }
            if (pc !== this.pc) { return; }
            this.sendSocketNotification("OFFER", { url: this.config.url, sdp: btoa(pc.localDescription.sdp), identifier: this.offerIdentifier() });
        };
        pc.addTransceiver("video", { direction: "recvonly" });
    },
});
