import { randomUUID } from 'node:crypto';
import type { ControlPlane } from '../../src/server/control-plane.ts';

export async function acquireKeyboard(plane: ControlPlane, agentId: string) {
  plane.config.terminalEnabled = true;
  const session = (await plane.state()).sessions.find(s => s.id === agentId)!;
  const { EventEmitter } = await import('node:events');
  class Socket extends EventEmitter {
    readyState = 1; bufferedAmount = 0; generation = '';
    send(text: string) { const f = JSON.parse(text); if (f.type === 'reset') this.generation = f.generation; }
    close() { if (this.readyState !== 1) return; this.readyState = 3; this.emit('close'); }
    terminate() { this.close(); }
  }
  const opened = await plane.terminals.open({protocol:2, target: { agentId: session.id, registrationId: session.registrationId }, cols: 80, rows: 24, clientInstanceId: randomUUID() });
  const socket = new Socket(); plane.terminals.connect(socket as unknown as import('ws').WebSocket);
  socket.emit('message', Buffer.from(JSON.stringify({ ticket: opened.ticket })), false);
  for (let n = 0; n < 50 && !socket.generation; n++) await new Promise(r => setTimeout(r, 5));
  const result = await plane.terminals.keyboard(opened.connectionId, { requestId: randomUUID(), action: 'acquire', expectedBootId:plane.authority.bootId,expectedGeneration: socket.generation, confirmReady: true });
  return { opened, result };
}
