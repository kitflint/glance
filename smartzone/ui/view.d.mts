// Types for the Glance host, which is TypeScript; the module itself is plain JavaScript with no dependencies.
export type SessionTile = {
  id: string; project: string; tool: string; model: string; state: string; size: string;
  fill: number | null; mark: { at: number; label: string } | null;
  cache: { state: string; line: string; minutesLeft: number | null; expiresAt: string | null; coolingMinutes: number };
  quiet: boolean; ended: boolean; guard: string | null; guardText: string | null; canAsk: boolean;
  popup: { kind: 'leaving' | 'cold'; text: string; canAsk?: boolean; note?: string; fresh?: string } | null;
  dollars: Record<string, string> | null; rank: number; thisBoard: boolean;
};
export function inFolders(root: unknown, folders: unknown, platform?: string): boolean;
export function sessionsView(options?: { env?: NodeJS.ProcessEnv; now?: number; boardFolders?: string[] }):
  { ok: true; sessions: SessionTile[]; notices?: boolean } | { ok: false; message: string };
export function requestHandover(options: { env?: NodeJS.ProcessEnv; sessionId: unknown; now?: number }):
  { ok: true; message: string } | { ok: false; status: number; message: string };
