import { adapterSourceDigest, runtimeAdapterDigests, shadowAdapterVersion } from '/code/garrytan/gbrain/src/shadow/adapter-identity.ts';
import { ADAPTER_FILE_DIGESTS } from '/code/garrytan/gbrain/src/shadow/adapter-digests.generated.ts';
console.log('generated', adapterSourceDigest(ADAPTER_FILE_DIGESTS));
console.log('runtime  ', adapterSourceDigest(runtimeAdapterDigests()));
console.log('version  ', shadowAdapterVersion());
