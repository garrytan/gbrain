import { adapterSourceDigest } from '/code/garrytan/gbrain/src/shadow/adapter-identity.ts';
import { ADAPTER_FILE_DIGESTS } from '/code/garrytan/gbrain/src/shadow/old-digests-probe.ts';
console.log('old', adapterSourceDigest(ADAPTER_FILE_DIGESTS));
