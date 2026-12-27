/** Tokens and realtime connections of the account in password-fake-storage.ts. */
import jwt from 'jsonwebtoken';
import { io as Client, type Socket as ClientSocket } from 'socket.io-client';

/**
 * An access and a refresh token signed `secondsAgo` seconds ago without a password version, as
 * the tokens of an account that never changed its password are.
 */
export function sessionFrom(secret: string, secondsAgo: number, id = 7) {
  const iat = Math.floor(Date.now() / 1000) - secondsAgo;
  return {
    access: jwt.sign({ id, email: 'reader@example.com', role: 'user', iat }, secret, {
      expiresIn: '1h',
    }),
    refresh: jwt.sign({ id, type: 'refresh', iat }, secret, { expiresIn: '30d' }),
  };
}

export const cookieNamed = (headers: unknown, name: string): string | undefined =>
  ([] as string[])
    .concat((headers as string[] | string | undefined) ?? [])
    .map((header) => header.match(new RegExp(`^${name}=([^;]*)`))?.[1])
    .find((value) => value !== undefined);

export function connect(baseUrl: string, namespace: string, token: string): ClientSocket {
  return Client(`${baseUrl}${namespace}`, {
    transports: ['polling'],
    timeout: 4000,
    reconnection: false,
    forceNew: true,
    extraHeaders: { Cookie: `accessToken=${token}` },
  });
}

const within = <T>(ms: number, fallback: T, start: (done: (value: T) => void) => void) =>
  new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    start((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });

/** 'connected' when the namespace keeps the connection, 'refused' when it does not. */
export async function connectionOutcome(baseUrl: string, namespace: string, token: string) {
  const client = connect(baseUrl, namespace, token);
  try {
    // /yjs accepts the transport first and then closes a connection without a session
    return await within<string>(namespace === '/yjs' ? 1500 : 6000, 'connected', (done) => {
      if (namespace !== '/yjs') client.on('connect', () => done('connected'));
      client.on('connect_error', () => done('refused'));
      client.on('yjs:error', () => done('refused'));
    });
  } finally {
    client.close();
  }
}

/** Why the transport of a connection closed, or 'still open' after `ms`. */
export const transportClosed = (client: ClientSocket, ms = 3000) =>
  within<string>(ms, 'still open', (done) => client.io.on('close', (reason) => done(reason)));

/** Open connections to both realtime namespaces; each promise says why the server closed it. */
export async function openSockets(baseUrl: string, token: string) {
  const sockets = ['/collab', '/yjs'].map((namespace) => connect(baseUrl, namespace, token));
  await Promise.all(
    sockets.map((socket) => new Promise<void>((resolve) => socket.on('connect', () => resolve())))
  );
  // /yjs reads the account after the transport connects
  await new Promise((resolve) => setTimeout(resolve, 200));
  const closed = sockets.map((socket) =>
    within<string>(4000, 'still open', (done) => socket.on('disconnect', (reason) => done(reason)))
  );
  return { closed: Promise.all(closed), close: () => sockets.forEach((socket) => socket.close()) };
}
