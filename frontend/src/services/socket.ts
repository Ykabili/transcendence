import { io } from "socket.io-client";

// A single Socket.IO connection shared by the authenticated application.
// VITE_SOCKET_URL may point to a development mock; otherwise the existing backend localhost:3000 is used
// unless a separate gateway URL is explicitly configured.
export const socket = io("http://localhost:3000",
  { autoConnect: false },
);

export function connectSocket(accessToken: string): void {
  // Keep credentials fresh for future handshakes and automatic reconnection.
  socket.auth = { token: accessToken };
  if (!socket.connected && !socket.active) {
    socket.connect();
  }
}

export function disconnectSocket(): void {
  socket.disconnect();
  socket.auth = {};
}
