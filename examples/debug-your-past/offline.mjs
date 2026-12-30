/** Lets no connection be opened, and counts who tries. */
import net from 'node:net';

export function closeNetwork() {
  const { connect } = net.Socket.prototype;
  let tried = 0;
  net.Socket.prototype.connect = () => {
    tried += 1;
    throw new Error('This demo opens no connection.');
  };
  return {
    tried: () => tried,
    open: () => {
      net.Socket.prototype.connect = connect;
    },
  };
}
