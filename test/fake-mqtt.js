// A broker just big enough for the Home Assistant tests, built on mqtt-packet
// (installed with mqtt): CONNECT with a last will, retained PUBLISH, SUBSCRIBE
// with + and # wildcards.
const net = require('node:net');
const mqttPacket = require('mqtt-packet');

const matches = (filter, topic) => {
  const f = filter.split('/'), t = topic.split('/');
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
};

function fakeBroker() {
  const retained = new Map();
  const published = []; // every PUBLISH from a client: { topic, payload, retain }
  const connects = [];
  const sessions = new Set();
  const deliver = (topic, payload, retain) => {
    for (const s of sessions) if (s.subs.some((f) => matches(f, topic))) s.send({ cmd: 'publish', topic, payload, retain, qos: 0 });
  };
  const store = (topic, payload) => (payload.length ? retained.set(topic, payload) : retained.delete(topic));
  const server = net.createServer((sock) => {
    const parser = mqttPacket.parser({ protocolVersion: 4 });
    const s = { subs: [], will: null, send: (p) => sock.write(mqttPacket.generate(p)), clean: false, sock };
    parser.on('packet', (p) => {
      switch (p.cmd) {
        case 'connect':
          connects.push(p);
          s.will = p.will;
          sessions.add(s);
          return s.send({ cmd: 'connack', returnCode: 0, sessionPresent: false });
        case 'publish':
          published.push({ topic: p.topic, payload: p.payload.toString(), retain: p.retain });
          if (p.retain) store(p.topic, p.payload);
          if (p.qos === 1) s.send({ cmd: 'puback', messageId: p.messageId });
          return deliver(p.topic, p.payload, false);
        case 'subscribe':
          s.subs.push(...p.subscriptions.map((x) => x.topic));
          s.send({ cmd: 'suback', messageId: p.messageId, granted: p.subscriptions.map(() => 0) });
          for (const [topic, payload] of retained) if (p.subscriptions.some((x) => matches(x.topic, topic))) s.send({ cmd: 'publish', topic, payload, retain: true, qos: 0 });
          return undefined;
        case 'pingreq': return s.send({ cmd: 'pingresp' });
        case 'disconnect': s.clean = true; return sock.end();
        default: return undefined;
      }
    });
    sock.on('data', (d) => parser.parse(d));
    sock.on('error', () => {});
    sock.on('close', () => {
      sessions.delete(s);
      if (!s.clean && s.will) {
        published.push({ topic: s.will.topic, payload: s.will.payload.toString(), retain: s.will.retain, will: true });
        if (s.will.retain) store(s.will.topic, s.will.payload);
        deliver(s.will.topic, s.will.payload, false);
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `mqtt://127.0.0.1:${server.address().port}`,
    retained, published, connects, sessions,
    // Sends a message to subscribed clients as another client would.
    inject: (topic, payload, { retain = false } = {}) => { if (retain) store(topic, Buffer.from(payload)); for (const x of sessions) if (x.subs.some((f) => matches(f, topic))) x.send({ cmd: 'publish', topic, payload, retain, qos: 0 }); },
    get: (topic) => { const v = retained.get(topic); return v === undefined ? undefined : v.toString(); },
    json: (topic) => JSON.parse(retained.get(topic).toString()),
    dropClients: () => { for (const x of sessions) x.sock.destroy(); },
    close: () => new Promise((r) => { for (const x of sessions) x.sock.destroy(); server.close(() => r()); }),
  })));
}

module.exports = { fakeBroker };
