/** A link being made between a phone and this server, as GHome asks for it. The code is only ever held in memory. */
export type PairingMethod = 'qr' | 'phone_code';
export type PairingStatus = 'preparing' | 'waiting' | 'finishing' | 'connected' | 'expired' | 'failed';
export interface PairingProblem { code: string; message: string }
