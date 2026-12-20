/**
 * Reusable chunked P2P file transfer over a dedicated WebRTC 'files' DataChannel.
 * Uses 16 KB binary chunks, bufferedamountlow backpressure, and streams incoming
 * chunks straight to the main-process FileReceiver (`Downloads/RemoteDesk`).
 */
(function initFileTransfer(global) {
  const CHUNK_SIZE = 16 * 1024;
  const HIGH_WATER_MARK = 1024 * 1024; // 1 MB
  const LOW_WATER_MARK = 256 * 1024;   // 256 KB

  function waitForDrain(channel) {
    if (channel.bufferedAmount <= HIGH_WATER_MARK) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        channel.removeEventListener('bufferedamountlow', finish);
        channel.removeEventListener('close', finish);
        resolve();
      };
      const timer = setTimeout(finish, 50);
      channel.addEventListener('bufferedamountlow', finish, { once: true });
      channel.addEventListener('close', finish, { once: true });
    });
  }

  class FileTransferChannel {
    constructor({ channel, role, canReceive, onProgress, onFileReceived, onFileSent, onError }) {
      this.channel = channel;
      this.role = role; // 'host' | 'controller'
      this.canReceive = canReceive || (() => true);
      this.onProgress = onProgress || (() => {});
      this.onFileReceived = onFileReceived || (() => {});
      this.onFileSent = onFileSent || (() => {});
      this.onError = onError || (() => {});

      this.queue = [];
      this.sending = false;
      this.closed = false;

      // Incoming receive state (serialized through receiveChain to preserve chunk order).
      this.currentReceive = null;
      this.receiveChain = Promise.resolve();

      this.channel.binaryType = 'arraybuffer';
      try {
        this.channel.bufferedAmountLowThreshold = LOW_WATER_MARK;
      } catch {
        // ignore if unsupported
      }

      this.channel.onmessage = (event) => {
        this.receiveChain = this.receiveChain
          .then(() => this._handleMessage(event.data))
          .catch((err) => this.onError({ message: err?.message || 'File receive error' }));
      };

      this.channel.addEventListener('open', () => {
        this._drainQueue();
      });

      this.channel.onclose = () => {
        this.closed = true;
        if (this.currentReceive) {
          window.remoteDesk.fileAbort({ role: this.role, id: this.currentReceive.id }).catch(() => {});
          this.currentReceive = null;
        }
      };
    }

    abortIncoming() {
      if (this.currentReceive) {
        const id = this.currentReceive.id;
        this.currentReceive = null;
        window.remoteDesk.fileAbort({ role: this.role, id }).catch(() => {});
      }
    }

    close() {
      this.closed = true;
      this.queue.length = 0;
      this.abortIncoming();
      try {
        this.channel.close();
      } catch {
        // ignore
      }
    }

    enqueueFiles(fileList) {
      const files = Array.from(fileList || []);
      if (files.length === 0) return;
      for (const file of files) {
        this.queue.push(file);
      }
      this._drainQueue();
    }

    async _drainQueue() {
      if (this.sending || this.closed) return;
      this.sending = true;
      try {
        while (this.queue.length > 0 && !this.closed && this.channel.readyState === 'open') {
          const file = this.queue.shift();
          await this._sendSingleFile(file);
        }
      } catch (err) {
        this.onError({ message: err?.message || 'File send failed' });
      } finally {
        this.sending = false;
      }
    }

    async _sendSingleFile(file) {
      const id = (crypto.randomUUID && crypto.randomUUID()) || `f-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const total = file.size;

      this.channel.send(JSON.stringify({
        type: 'file-start',
        id,
        name: file.name,
        size: total,
      }));

      let offset = 0;
      while (offset < total) {
        if (this.closed || this.channel.readyState !== 'open') {
          throw new Error('File channel closed during transfer');
        }
        await waitForDrain(this.channel);
        const slice = file.slice(offset, offset + CHUNK_SIZE);
        const buf = await slice.arrayBuffer();
        this.channel.send(buf);
        offset += buf.byteLength;
        this.onProgress({
          direction: 'send',
          id,
          name: file.name,
          transferred: offset,
          total,
        });
      }

      this.channel.send(JSON.stringify({
        type: 'file-end',
        id,
      }));

      this.onFileSent({ id, name: file.name, size: total });
    }

    async _handleMessage(data) {
      if (typeof data === 'string') {
        let msg;
        try {
          msg = JSON.parse(data);
        } catch {
          return;
        }

        if (msg.type === 'file-start') {
          if (!this.canReceive()) {
            this.channel.send(JSON.stringify({
              type: 'file-error',
              id: msg.id,
              message: 'Host disabled or paused file transfers',
            }));
            return;
          }
          const res = await window.remoteDesk.fileBegin({
            role: this.role,
            id: msg.id,
            name: msg.name,
            size: msg.size,
          });
          if (!res?.ok) {
            this.onError({ message: res?.error || 'Could not start file receive' });
            this.channel.send(JSON.stringify({
              type: 'file-error',
              id: msg.id,
              message: res?.error || 'Rejected by receiver',
            }));
            return;
          }
          this.currentReceive = {
            id: msg.id,
            name: res.safeName || msg.name,
            total: Number(msg.size) || 0,
            transferred: 0,
          };
          this.onProgress({
            direction: 'receive',
            id: msg.id,
            name: this.currentReceive.name,
            transferred: 0,
            total: this.currentReceive.total,
          });
          return;
        }

        if (msg.type === 'file-end') {
          if (!this.currentReceive || this.currentReceive.id !== msg.id) return;
          const rx = this.currentReceive;
          this.currentReceive = null;
          const done = await window.remoteDesk.fileFinish({ role: this.role, id: rx.id });
          if (!done?.ok) {
            this.onError({ message: done?.error || 'File finish failed' });
            return;
          }
          this.onFileReceived({
            id: rx.id,
            name: done.fileName,
            size: done.size,
            savedPath: done.savedPath,
          });
          return;
        }

        if (msg.type === 'file-abort') {
          this.abortIncoming();
          return;
        }

        if (msg.type === 'file-error') {
          this.onError({ message: msg.message || 'Remote rejected file' });
          return;
        }
        return;
      }

      if (data instanceof ArrayBuffer) {
        if (!this.currentReceive) return;
        if (!this.canReceive()) {
          this.abortIncoming();
          return;
        }
        const res = await window.remoteDesk.fileChunk({
          role: this.role,
          id: this.currentReceive.id,
          chunk: new Uint8Array(data),
        });
        if (!res?.ok) {
          this.currentReceive = null;
          this.onError({ message: res?.error || 'Chunk write failed' });
          return;
        }
        this.currentReceive.transferred = res.receivedBytes;
        this.onProgress({
          direction: 'receive',
          id: this.currentReceive.id,
          name: this.currentReceive.name,
          transferred: this.currentReceive.transferred,
          total: this.currentReceive.total,
        });
      }
    }
  }

  global.FileTransferChannel = FileTransferChannel;
})(window);
