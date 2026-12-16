// DSH replays outstanding requests on $events. The matching client must
// stay connected until the HTTP result is submitted.
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';

const lines = createInterface({ input: process.stdin });
lines.once('line', line => {
  const { bin, port, cookie } = JSON.parse(line);
  const WebSocket = createRequire(bin)('ws');
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/remote.mux`, {
    origin: `http://127.0.0.1:${port}`, headers: { Cookie: cookie }, handshakeTimeout: 4000,
  });
  socket.on('open', () => {
    for (const endpoint of ['$events', 'workspace/follow'])
      socket.send(JSON.stringify({ type: 'open', streamId: endpoint, endpoint, payload: { args: {} } }));
  });
  socket.on('message', data => {
    const { type, streamId, value } = JSON.parse(data);
    if (streamId === 'workspace/follow') {
      if (type === 'item' && ['baseline', 'archived'].includes(value.type))
        console.log(JSON.stringify({ type: 'archived', ids: (value.value ?? value).archivedSessionIds }));
      return;
    }
    if (type !== 'item') process.exit(1);
    if (value.type !== 'waterfall' || ['approval/request', 'user-questions/request'].includes(value.event))
      console.log(JSON.stringify(value));
  });
  socket.on('close', () => process.exit());
  socket.on('error', () => process.exit(1));
});
lines.on('close', () => process.exit());
