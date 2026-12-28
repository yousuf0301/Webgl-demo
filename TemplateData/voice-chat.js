class RoomVoiceChat {
  constructor(onChange) {
    this.onChange = onChange;
    this.session = null;
    this.notice = "";
  }

  get micState() {
    const session = this.session;
    if (!session?.ready) return 0;
    return session.track.enabled ? 1 : 2;
  }

  async join(server, room) {
    if (this.session) return;
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia ||
        !window.RTCPeerConnection || !window.crypto?.randomUUID) {
      this.notice = "Voice chat needs an HTTPS page and microphone support.";
      this.update();
      return;
    }

    const session = {
      endpoint: new URL("/api/room/voice", server), room,
      id: crypto.randomUUID(), token: crypto.randomUUID(),
      ready: false, registered: false, stream: null, peers: new Map(),
      outgoing: [], sequence: 0, after: 0, timer: null, request: null,
    };
    this.session = session;
    this.notice = "";
    this.update();

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (this.session !== session) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      session.stream = stream;
      session.track = stream.getAudioTracks()[0];
      if (!session.track) throw new Error("Microphone unavailable.");
      session.track.onended = () => {
        if (this.session === session) this.leave("Microphone disconnected. Tap Enable Mic to try again.");
      };
      session.registered = true;
      this.update();
      const response = await this.send(session, { action: "join" });
      if (this.session !== session) return;

      session.iceServers = response.iceServers;
      session.ready = true;
      this.update();
      this.poll(session);
    } catch (error) {
      if (this.session === session) {
        const message = error.name === "NotAllowedError" ? "Allow microphone access, then tap Enable Mic to try again." :
          error.name === "NotFoundError" ? "No microphone was found." :
          error.status ? error.message : "Could not start voice chat. Try again.";
        this.leave(message);
      }
    }
  }

  leave(message = "") {
    const session = this.session;
    this.session = null;
    this.notice = message;
    if (session) {
      clearTimeout(session.timer);
      session.request?.abort();
      session.stream?.getTracks().forEach(track => track.stop());
      for (const id of session.peers.keys()) this.closePeer(session, id);
      if (session.registered) {
        fetch(session.endpoint, {
          method: "POST", headers: { "Content-Type": "application/json" }, keepalive: true,
          body: this.body(session, { action: "leave" }),
        }).catch(() => {});
      }
    }
    this.update();
  }

  toggleMic() {
    const state = this.micState;
    if (!state) return;
    this.session.track.enabled = state === 2;
    this.resumeAudio();
    this.update();
  }

  resumeAudio() {
    const session = this.session;
    if (!session) return;
    for (const peer of session.peers.values()) {
      if (peer.playbackBlocked) this.playAudio(session, peer);
    }
  }

  body(session, data) {
    return JSON.stringify({ room: session.room, id: session.id, token: session.token, ...data });
  }

  async send(session, data) {
    const controller = new AbortController();
    session.request = controller;
    const timeout = setTimeout(() => controller.abort(), 6000);
    try {
      const response = await fetch(session.endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: this.body(session, data), signal: controller.signal,
      });
      const contentType = response.headers.get("Content-Type") || "";
      const payload = contentType.includes("application/json") ? await response.json() : null;
      if (!response.ok || !payload) {
        const error = new Error(payload?.error || "Voice chat service is unavailable.");
        error.status = response.status;
        throw error;
      }
      return payload;
    } finally {
      session.request = null;
      clearTimeout(timeout);
    }
  }

  async poll(session) {
    let delay = 450;
    const sent = session.outgoing.slice(0, 4);
    try {
      const result = await this.send(session, { action: "poll", after: session.after, signals: sent });
      if (this.session !== session) return;
      session.outgoing.splice(0, sent.length);
      session.reconnecting = false;

      const members = new Set(result.peers);
      for (const id of session.peers.keys()) {
        if (!members.has(id)) this.closePeer(session, id);
      }
      for (const id of members) {
        if (!session.peers.has(id)) {
          const peer = this.openPeer(session, id);
          // Only one peer in each pair offers, so simultaneous joins cannot cause competing offers.
          if (session.id < id) this.offer(session, id, peer);
        }
      }
      for (const message of result.signals) {
        const peer = session.peers.get(message.from);
        if (peer) await this.receive(session, message, peer);
        if (this.session !== session) return;
        session.after = message.number;
      }
      if (session.outgoing.length) delay = 0;
    } catch (error) {
      if (this.session !== session) return;
      if (error.status >= 400 && error.status < 500) {
        this.leave(error.message);
        return;
      }
      session.reconnecting = true;
      delay = 1200;
    }
    this.update();
    session.timer = setTimeout(() => this.poll(session), delay);
  }

  openPeer(session, id) {
    const connection = new RTCPeerConnection({ iceServers: session.iceServers });
    const peer = { connection, candidates: [], audio: null, playbackBlocked: false, failed: false };
    session.peers.set(id, peer);
    connection.addTrack(session.track, session.stream);
    connection.onicecandidate = event => {
      if (event.candidate) this.queue(session, id, peer, { candidate: event.candidate.toJSON() });
    };
    connection.onconnectionstatechange = () => { if (this.session === session) this.update(); };
    connection.ontrack = event => {
      if (this.session !== session || session.peers.get(id) !== peer) return;
      peer.audio ??= document.createElement("audio");
      peer.audio.autoplay = true;
      peer.audio.setAttribute("playsinline", "");
      peer.audio.srcObject = event.streams[0] || new MediaStream([event.track]);
      if (!peer.audio.isConnected) document.body.appendChild(peer.audio);
      this.playAudio(session, peer);
    };
    return peer;
  }

  closePeer(session, id) {
    const peer = session.peers.get(id);
    session.peers.delete(id);
    peer.connection.close();
    if (peer.audio) {
      peer.audio.pause();
      peer.audio.srcObject = null;
      peer.audio.remove();
    }
  }

  playAudio(session, peer) {
    const audio = peer.audio;
    audio?.play().then(() => { peer.playbackBlocked = false; }, () => { peer.playbackBlocked = true; }).finally(() => {
      if (this.session === session) this.update();
    });
  }

  queue(session, id, peer, data) {
    if (this.session === session && session.peers.get(id) === peer) {
      session.outgoing.push({ to: id, sequence: ++session.sequence, ...data });
    }
  }

  async offer(session, id, peer) {
    try {
      await peer.connection.setLocalDescription(await peer.connection.createOffer());
      this.queue(session, id, peer, { description: peer.connection.localDescription.toJSON() });
    } catch {
      peer.failed = true;
      if (this.session === session) this.update();
    }
  }

  async receive(session, message, peer) {
    const connection = peer.connection;
    try {
      if (message.description) {
        await connection.setRemoteDescription(message.description);
        for (const candidate of peer.candidates.splice(0)) await connection.addIceCandidate(candidate);
        if (message.description.type === "offer") {
          await connection.setLocalDescription(await connection.createAnswer());
          this.queue(session, message.from, peer, { description: connection.localDescription.toJSON() });
        }
      } else if (connection.remoteDescription) {
        await connection.addIceCandidate(message.candidate);
      } else {
        peer.candidates.push(message.candidate);
      }
    } catch {
      peer.failed = true;
    }
  }

  update() {
    const session = this.session;
    const state = this.micState;
    let status = this.notice;
    let playbackBlocked = false;
    if (session && !session.ready) status = session.registered ? "Connecting voice…" : "Allow microphone access…";
    if (session?.ready) {
      const peers = [...session.peers.values()];
      playbackBlocked = peers.some(peer => peer.playbackBlocked);
      const connected = peers.filter(peer => peer.connection.connectionState === "connected").length;
      if (playbackBlocked) status = "Tap Play Audio to hear the room.";
      else if (session.reconnecting) status = "Reconnecting voice…";
      else if (connected) status = `${connected + 1} in voice chat`;
      else if (peers.some(peer => peer.failed || peer.connection.connectionState === "failed")) {
        status = "Voice could not connect. Tap Leave Voice, then Enable Mic.";
      } else {
        status = peers.length ? "Connecting voice…" : "Waiting for another player to join voice.";
      }
    }
    this.onChange({ state, busy: !!session && !session.ready, active: !!session, playbackBlocked, status });
  }
}
