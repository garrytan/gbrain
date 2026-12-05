// gbrain v0.60.808.0+ verifies FIPS 204 `ml-dsa-65` release keys via `KeyObject.asymmetricKeyType`
// (Node 24 / Bun 1.4.4), which the hoisted @types/node 18 `KeyType` union does not include yet.
import type {
  JsonWebKeyInput,
  KeyLike,
  KeyObject as NodeKeyObject,
  KeyType as NodeKeyType,
  PrivateKeyInput,
  PublicKeyInput,
  SignJsonWebKeyInput,
  SignKeyObjectInput,
  SignPrivateKeyInput,
  VerifyJsonWebKeyInput,
  VerifyKeyObjectInput,
  VerifyPublicKeyInput,
} from 'crypto';

declare module 'node:crypto' {
  export type KeyType = NodeKeyType | 'ml-dsa-44' | 'ml-dsa-65' | 'ml-dsa-87';
  export type KeyObject = Omit<NodeKeyObject, 'asymmetricKeyType'> & {
    asymmetricKeyType?: KeyType | undefined;
  };
  export function createPrivateKey(
    key: PrivateKeyInput | string | Buffer | JsonWebKeyInput,
  ): KeyObject;
  export function createPublicKey(
    key: PublicKeyInput | string | Buffer | KeyObject | NodeKeyObject | JsonWebKeyInput,
  ): KeyObject;
  export function sign(
    algorithm: string | null | undefined,
    data: NodeJS.ArrayBufferView,
    key: KeyLike | KeyObject | SignKeyObjectInput | SignPrivateKeyInput | SignJsonWebKeyInput,
  ): Buffer;
  export function sign(
    algorithm: string | null | undefined,
    data: NodeJS.ArrayBufferView,
    key: KeyLike | KeyObject | SignKeyObjectInput | SignPrivateKeyInput | SignJsonWebKeyInput,
    callback: (error: Error | null, data: Buffer) => void,
  ): void;
  export function verify(
    algorithm: string | null | undefined,
    data: NodeJS.ArrayBufferView,
    key: KeyLike | KeyObject | VerifyKeyObjectInput | VerifyPublicKeyInput | VerifyJsonWebKeyInput,
    signature: NodeJS.ArrayBufferView,
  ): boolean;
  export function verify(
    algorithm: string | null | undefined,
    data: NodeJS.ArrayBufferView,
    key: KeyLike | KeyObject | VerifyKeyObjectInput | VerifyPublicKeyInput | VerifyJsonWebKeyInput,
    signature: NodeJS.ArrayBufferView,
    callback: (error: Error | null, result: boolean) => void,
  ): void;
}
