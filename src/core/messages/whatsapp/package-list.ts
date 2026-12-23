/**
 * The WhatsApp client, downloaded when WhatsApp is connected (../packages.ts): Baileys 7.3.0 and everything it needs, each at one
 * exact version with the SHA-512 the npm registry published for it. No install script runs. All of them are MIT, BSD,
 * ISC, Apache-2.0, 0BSD or BlueOak licensed. Type-only packages are left out.
 */
import type { PackageSet } from '../packages.ts';

export const WHATSAPP_PACKAGES: PackageSet = {
  name: 'baileys-7.3.0',
  bundle: 'node_modules/baileys/lib/index.js',
  // Next to the two WebAssembly files it reads by their place.
  entry: 'node_modules/baileys-core/dist/whatsapp.js',
  packages: [
    ['node_modules/@cacheable/memory', 'https://registry.npmjs.org/@cacheable/memory/-/memory-2.2.2.tgz', 'sha512-3hVfIqv0zB6W6TmFQS/O5qJY5G/PHpIFWn97VJso4m/GhjQra3X5Pwr7ST1e2QH5I0XBVCY55IK4ZvaP/HO1qw=='],
    ['node_modules/@cacheable/memory/node_modules/hookified', 'https://registry.npmjs.org/hookified/-/hookified-3.3.1.tgz', 'sha512-ORUEDMQ9CkwDKKg4hAwMiCQ4famgD9kSsVzpfsDlyviBRWJ1As3M9yaJvpIH702Ru7MJGFnOLeabeHKxwqE/5A=='],
    ['node_modules/@cacheable/node-cache', 'https://registry.npmjs.org/@cacheable/node-cache/-/node-cache-1.7.6.tgz', 'sha512-6Omk2SgNnjtxB5f/E6bTIWIt5xhdpx39fGNRQgU9lojvRxU68v+qY+SXXLsp3ZGukqoPjsK21wZ6XABFr/Ge3A=='],
    ['node_modules/@cacheable/utils', 'https://registry.npmjs.org/@cacheable/utils/-/utils-2.5.2.tgz', 'sha512-tg+/fHidqcD3cDa1n3CzrGjCVL9UzxP4UORvMgNtR1qSa3k95v8qkD3JfigHJwkoyec3ewI4pDlSIvWbs709pQ=='],
    ['node_modules/@hapi/boom', 'https://registry.npmjs.org/@hapi/boom/-/boom-9.1.4.tgz', 'sha512-Ls1oH8jaN1vNsqcaHVYJrKmgMcKsC1wcp8bujvXrHaAqD2iDYq3HoOwsxwo09Cuda5R5nC0o0IxlrlTuvPuzSw=='],
    ['node_modules/@hapi/hoek', 'https://registry.npmjs.org/@hapi/hoek/-/hoek-9.3.0.tgz', 'sha512-/c6rf4UJlmHlC9b5BaNvzAcFv7HZ2QHaV0D4/HNlBdvFnvQq8RI4kYdhyPCl7Xj+oWvTWQ8ujhqS53LIgAe6KQ=='],
    ['node_modules/@keyv/bigmap', 'https://registry.npmjs.org/@keyv/bigmap/-/bigmap-1.3.1.tgz', 'sha512-WbzE9sdmQtKy8vrNPa9BRnwZh5UF4s1KTmSK0KUVLo3eff5BlQNNWDnFOouNpKfPKDnms9xynJjsMYjMaT/aFQ=='],
    ['node_modules/@keyv/bigmap/node_modules/hashery', 'https://registry.npmjs.org/hashery/-/hashery-1.5.1.tgz', 'sha512-iZyKG96/JwPz1N55vj2Ie2vXbhu440zfUfJvSwEqEbeLluk7NnapfGqa7LH0mOsnDxTF85Mx8/dyR6HfqcbmbQ=='],
    ['node_modules/@keyv/serialize', 'https://registry.npmjs.org/@keyv/serialize/-/serialize-1.1.1.tgz', 'sha512-dXn3FZhPv0US+7dtJsIi2R+c7qWYiReoEh5zUntWCf4oSpMNib8FDhSoed6m3QyZdx5hK7iLFkYk3rNxwt8vTA=='],
    ['node_modules/@pinojs/redact', 'https://registry.npmjs.org/@pinojs/redact/-/redact-0.4.0.tgz', 'sha512-k2ENnmBugE/rzQfEcdWHcCY+/FM3VLzH9cYEsbdsoqrvzAKRhUZeRNhAZvB8OitQJ1TBed3yqWtdjzS6wJKBwg=='],
    ['node_modules/@protobufjs/aspromise', 'https://registry.npmjs.org/@protobufjs/aspromise/-/aspromise-1.1.2.tgz', 'sha512-j+gKExEuLmKwvz3OgROXtrJ2UG2x8Ch2YZUxahh+s1F2HZ+wAceUNLkvy6zKCPVRkU++ZWQrdxsUeQXmcg4uoQ=='],
    ['node_modules/@protobufjs/base64', 'https://registry.npmjs.org/@protobufjs/base64/-/base64-1.1.2.tgz', 'sha512-AZkcAA5vnN/v4PDqKyMR5lx7hZttPDgClv83E//FMNhR2TMcLUhfRUBHCmSl0oi9zMgDDqRUJkSxO3wm85+XLg=='],
    ['node_modules/@protobufjs/codegen', 'https://registry.npmjs.org/@protobufjs/codegen/-/codegen-2.0.5.tgz', 'sha512-zgXFLzW3Ap33e6d0Wlj4MGIm6Ce8O89n/apUaGNB/jx+hw+ruWEp7EwGUshdLKVRCxZW12fp9r40E1mQrf/34g=='],
    ['node_modules/@protobufjs/eventemitter', 'https://registry.npmjs.org/@protobufjs/eventemitter/-/eventemitter-1.1.1.tgz', 'sha512-vW1GmwMZNnL+gMRaovlh9yZX74kc+TTU3FObkkurpMaRtBfLP3ldjS9KQWlwZgraRE0+dheEEoAxdzcJQ8eXZg=='],
    ['node_modules/@protobufjs/fetch', 'https://registry.npmjs.org/@protobufjs/fetch/-/fetch-1.1.1.tgz', 'sha512-GpptLrs57adMSuHi3VNj0mAF8dwh36LMaYF6XyJ6JMWlVsc+t42tm1HSEDmOs3A8fC9yyeisgLhsTVQokOZ0zw=='],
    ['node_modules/@protobufjs/float', 'https://registry.npmjs.org/@protobufjs/float/-/float-1.0.2.tgz', 'sha512-Ddb+kVXlXst9d+R9PfTIxh1EdNkgoRe5tOX6t01f1lYWOvJnSPDBlG241QLzcyPdoNTsblLUdujGSE4RzrTZGQ=='],
    ['node_modules/@protobufjs/path', 'https://registry.npmjs.org/@protobufjs/path/-/path-1.1.2.tgz', 'sha512-6JOcJ5Tm08dOHAbdR3GrvP+yUUfkjG5ePsHYczMFLq3ZmMkAD98cDgcT2iA1lJ9NVwFd4tH/iSSoe44YWkltEA=='],
    ['node_modules/@protobufjs/pool', 'https://registry.npmjs.org/@protobufjs/pool/-/pool-1.1.0.tgz', 'sha512-0kELaGSIDBKvcgS4zkjz1PeddatrjYcmMWOlAuAPwAeccUrPHdUqo/J6LiymHHEiJT5NrF1UVwxY14f+fy4WQw=='],
    ['node_modules/@protobufjs/utf8', 'https://registry.npmjs.org/@protobufjs/utf8/-/utf8-1.1.2.tgz', 'sha512-b1UQwcEZ4yCnMCD8DAL1VlbvBJE9/IX4FTIp7BG1xYpf29SLazLSrqUkj4w7Y5y7cCVP6E5tcqqcI0xemPkHug=='],
    ['node_modules/async-mutex', 'https://registry.npmjs.org/async-mutex/-/async-mutex-0.5.0.tgz', 'sha512-1A94B18jkJ3DYq284ohPxoXbfTA5HsQ7/Mf4DEhcyLx3Bz27Rh59iScbB6EPiP+B+joue6YCxcMXSbFC1tZKwA=='],
    ['node_modules/atomic-sleep', 'https://registry.npmjs.org/atomic-sleep/-/atomic-sleep-1.0.0.tgz', 'sha512-kNOjDqAh7px0XWNI+4QbzoiR/nTkHAWNud2uvnJquD1/x5a7EQZMJT0AczqK0Qn67oY/TTQ1LbUKajZpp3I9tQ=='],
    ['node_modules/baileys', 'https://registry.npmjs.org/baileys/-/baileys-7.3.0.tgz', 'sha512-fLsudQfDQfe1hbI4wj/eagE+oIg1Y27d5n7nb9Rzhe+6ZaZTxmgTMMYSxEq5Uoa45SjY/tYgmLi1iKGu5QgVOw=='],
    ['node_modules/baileys-core', 'https://registry.npmjs.org/baileys-core/-/baileys-core-0.6.1.tgz', 'sha512-drQflkpZlOfcmvOfJLNknQFncbo5grCFRPPIk4uSD4tmZ1JSCoSeWHbbVmBNgj2ScT59YPRvC9N0xsatrqLutg=='],
    ['node_modules/cacheable', 'https://registry.npmjs.org/cacheable/-/cacheable-2.6.0.tgz', 'sha512-VluBvpFvZJHlgdtHed9KbiYojHJowXnGMeA2ynHZ5YtFHNx5upeqnwuw3U0C3IWRbjjolaRxC+l18zr96ei3KA=='],
    ['node_modules/cacheable/node_modules/hookified', 'https://registry.npmjs.org/hookified/-/hookified-3.3.1.tgz', 'sha512-ORUEDMQ9CkwDKKg4hAwMiCQ4famgD9kSsVzpfsDlyviBRWJ1As3M9yaJvpIH702Ru7MJGFnOLeabeHKxwqE/5A=='],
    ['node_modules/hashery', 'https://registry.npmjs.org/hashery/-/hashery-3.0.6.tgz', 'sha512-o5cIFPKDvcNbz8gjVfiguXhjnByXuEPLT3c39hsxD59sLA/6odMTRQNT2DFskAo/i8URfwLZfnqJG1xjVCBi+Q=='],
    ['node_modules/hashery/node_modules/hookified', 'https://registry.npmjs.org/hookified/-/hookified-3.3.1.tgz', 'sha512-ORUEDMQ9CkwDKKg4hAwMiCQ4famgD9kSsVzpfsDlyviBRWJ1As3M9yaJvpIH702Ru7MJGFnOLeabeHKxwqE/5A=='],
    ['node_modules/hookified', 'https://registry.npmjs.org/hookified/-/hookified-1.15.1.tgz', 'sha512-MvG/clsADq1GPM2KGo2nyfaWVyn9naPiXrqIe4jYjXNZQt238kWyOGrsyc/DmRAQ+Re6yeo6yX/yoNCG5KAEVg=='],
    ['node_modules/keyv', 'https://registry.npmjs.org/keyv/-/keyv-5.6.0.tgz', 'sha512-CYDD3SOtsHtyXeEORYRx2qBtpDJFjRTGXUtmNEMGyzYOKj1TE3tycdlho7kA1Ufx9OYWZzg52QFBGALTirzDSw=='],
    ['node_modules/libsignal', 'https://registry.npmjs.org/libsignal/-/libsignal-7.0.1.tgz', 'sha512-2IIW9BfGmvPvFU3nOisec2x4WU4HKkJzgceXQMGQ6OH3qBiv1vITOCTii0AAK6gEeFDrtTXPFLiNjSzdmaHB6w=='],
    ['node_modules/long', 'https://registry.npmjs.org/long/-/long-5.3.2.tgz', 'sha512-mNAgZ1GmyNhD7AuqnTG3/VQ26o760+ZYBPKjPvugO8+nLbYfX6TVpJPseBvopbdY+qpZ/lKUnmEc1LeZYS3QAA=='],
    ['node_modules/lru-cache', 'https://registry.npmjs.org/lru-cache/-/lru-cache-11.6.6.tgz', 'sha512-Heyr7jU6mBSH7OHibrSrq9YqnGbWmIoYpJgGwhht+5bKBRHK1yPNf/OFk+1MnWTewID1IoALBqctcte5zvu/Kw=='],
    ['node_modules/on-exit-leak-free', 'https://registry.npmjs.org/on-exit-leak-free/-/on-exit-leak-free-2.1.2.tgz', 'sha512-0eJJY6hXLGf1udHwfNftBqH+g73EU4B504nZeKpz1sYRKafAghwxEJunB2O7rDZkL4PGfsMVnTXZ2EjibbqcsA=='],
    ['node_modules/pino', 'https://registry.npmjs.org/pino/-/pino-9.14.0.tgz', 'sha512-8OEwKp5juEvb/MjpIc4hjqfgCNysrS94RIOMXYvpYCdm/jglrKEiAYmiumbmGhCvs+IcInsphYDFwqrjr7398w=='],
    ['node_modules/pino-abstract-transport', 'https://registry.npmjs.org/pino-abstract-transport/-/pino-abstract-transport-2.0.0.tgz', 'sha512-F63x5tizV6WCh4R6RHyi2Ml+M70DNRXt/+HANowMflpgGFMAym/VKm6G7ZOQRjqN7XbGxK1Lg9t6ZrtzOaivMw=='],
    ['node_modules/pino-std-serializers', 'https://registry.npmjs.org/pino-std-serializers/-/pino-std-serializers-7.1.0.tgz', 'sha512-BndPH67/JxGExRgiX1dX0w1FvZck5Wa4aal9198SrRhZjH3GxKQUKIBnYJTdj2HDN3UQAS06HlfcSbQj2OHmaw=='],
    ['node_modules/process-warning', 'https://registry.npmjs.org/process-warning/-/process-warning-5.1.1.tgz', 'sha512-oCkNVj4OKnKEcocVBcDfiIugN1/cE6rgfT3nCtzeqZPA8+rIxMaQ0xXzIkGP8Gj2qUaP1UR7uhJ1VD8lUCpzCg=='],
    ['node_modules/protobufjs', 'https://registry.npmjs.org/protobufjs/-/protobufjs-7.6.6.tgz', 'sha512-dYDWdjSl5RNb7SgPxGQcRU+GtvP7s2fpkrY0r432PcOIaZ0/rBcxEZnQN67iJhFuQiVw754JDoPruPCNdGsbjg=='],
    ['node_modules/protococktail', 'https://registry.npmjs.org/protococktail/-/protococktail-3.1058448691.0.tgz', 'sha512-859rKEIiZhtSDaMdhedXumQGvFmRIjk1U03sVgGYxXV8CnMXKIJAsFAHGl1QVJXlBwrVvHujmWF1joqSNy/Ifw=='],
    ['node_modules/qified', 'https://registry.npmjs.org/qified/-/qified-0.13.4.tgz', 'sha512-LaDq8WI96p84Ep/TLtUevOKqrf5SNG1F/tGWIqNvWXpJVUoxED4BFYEs0aPxqDGTkHhp8flRhVzIEiO7F9GOPA=='],
    ['node_modules/qified/node_modules/hookified', 'https://registry.npmjs.org/hookified/-/hookified-3.3.1.tgz', 'sha512-ORUEDMQ9CkwDKKg4hAwMiCQ4famgD9kSsVzpfsDlyviBRWJ1As3M9yaJvpIH702Ru7MJGFnOLeabeHKxwqE/5A=='],
    ['node_modules/quick-format-unescaped', 'https://registry.npmjs.org/quick-format-unescaped/-/quick-format-unescaped-4.0.4.tgz', 'sha512-tYC1Q1hgyRuHgloV/YXs2w15unPVh8qfu/qCTfhTYamaw7fyhumKa2yGpdSo87vY32rIclj+4fWYQXUMs9EHvg=='],
    ['node_modules/real-require', 'https://registry.npmjs.org/real-require/-/real-require-0.2.0.tgz', 'sha512-57frrGM/OCTLqLOAh0mhVA9VBMHd+9U7Zb2THMGdBUoZVOtGbJzjxsYGDJ3A9AYYCP4hn6y1TVbaOfzWtm5GFg=='],
    ['node_modules/safe-stable-stringify', 'https://registry.npmjs.org/safe-stable-stringify/-/safe-stable-stringify-2.5.0.tgz', 'sha512-b3rppTKm9T+PsVCBEOUR46GWI7fdOs00VKZ1+9c1EWDaDMvjQc6tUwuFyIprgGgTcWoVHSKrU8H31ZHA2e0RHA=='],
    ['node_modules/sonic-boom', 'https://registry.npmjs.org/sonic-boom/-/sonic-boom-4.2.1.tgz', 'sha512-w6AxtubXa2wTXAUsZMMWERrsIRAdrK0Sc+FUytWvYAhBJLyuI4llrMIC1DtlNSdI99EI86KZum2MMq3EAZlF9Q=='],
    ['node_modules/split2', 'https://registry.npmjs.org/split2/-/split2-4.2.0.tgz', 'sha512-UcjcJOWknrNkF6PLX83qcHM6KHgVKNkV62Y8a5uYDVv9ydGQVwAHMKqHdJje1VTWpljG0WYpCDhrCdAOYH4TWg=='],
    ['node_modules/thread-stream', 'https://registry.npmjs.org/thread-stream/-/thread-stream-3.2.0.tgz', 'sha512-zLBvqpwr4Esa0kRjcrzGU6zL25lePWaCLMx0RQFrmteozIfeNdaMLpG5U7PeHzvlFkAWaRKA9/KVW4F60iB+qw=='],
    ['node_modules/tslib', 'https://registry.npmjs.org/tslib/-/tslib-2.9.1.tgz', 'sha512-a4Ux9VKuIMHsOS7ENbEq6hK2ZGYIT27Rtl0E4eD9KqwxhKiQeMZE/9xb3IdYwWaSOyIBQLExhQgXDTYoiCxnWA=='],
    ['node_modules/ws', 'https://registry.npmjs.org/ws/-/ws-8.23.4.tgz', 'sha512-fCvBW950sCPQdxt9hnxMvBNfEuoVX+yoX47AfFV1lrNkH2UVa51ek9M44MbNYqJ8yL6akB3JNdzSYGjeDv3DMw=='],
  ],
  patches: [{
    // Every stanza the library sends passes through this one function. The gate (gate.ts) is asked first, so what it
    // refuses never reaches the connection, whatever part of the library wanted to send it.
    file: 'node_modules/baileys/lib/Socket/socket.js',
    find: `        const buff = encodeBinaryNode(frame);
        return sendRawMessage(buff);`,
    replace: `        const refused = config.refuseFrame(frame);
        if (refused) {
            return Promise.reject(refused);
        }
        const buff = encodeBinaryNode(frame);
        return sendRawMessage(buff);`,
  }, {
    // The two places that tell WhatsApp a message has arrived. The collector puts it on disk first; if that fails, it ends the process.
    file: 'node_modules/baileys/lib/Socket/messages-recv.js',
    find: `                await answerDecrypted(node, () => sendReceipt(msg.key.remoteJid, msg.key.participant, `,
    replace: `                config.beforeReceipt(msg);
                await answerDecrypted(node, () => sendReceipt(msg.key.remoteJid, msg.key.participant, `,
  }, {
    file: 'node_modules/baileys/lib/Socket/messages-recv.js',
    find: `                        await answerDecrypted(node, () => sendReceipt(msg.key.remoteJid, participant, `,
    replace: `                        config.beforeReceipt(msg);
                        await answerDecrypted(node, () => sendReceipt(msg.key.remoteJid, participant, `,
  }],
};
