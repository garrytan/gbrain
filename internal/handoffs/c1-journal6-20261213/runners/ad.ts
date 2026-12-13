import { adapterSourceDigest } from '/code/wt-c1-journal/src/shadow/adapter-identity.ts';
import { ADAPTER_FILE_DIGESTS as OLD } from '/var/tmp/old-digests.ts';
console.log('old', adapterSourceDigest(OLD)); console.log('new', adapterSourceDigest());
