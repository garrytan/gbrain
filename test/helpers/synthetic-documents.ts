import * as zlib from 'node:zlib';

export interface ZipEntrySpec {
  name: string;
  data: Buffer | string;
  method?: number; // 0 = STORED, 8 = DEFLATED (default), or arbitrary for testing unsupported methods
  flags?: number;
  versionMadeBy?: number;
  externalAttrs?: number;
  crcOverride?: number;
  compSizeOverride?: number;
  uncompSizeOverride?: number;
  lfhNameOverride?: string;
  lfhFlagsOverride?: number;
  lfhCrcOverride?: number;
  lfhCompSizeOverride?: number;
  lfhUncompSizeOverride?: number;
  cdExtra?: Buffer;
  lfhExtra?: Buffer;
  rawCompressedOverride?: Buffer;
  useDataDescriptor?: boolean;
  dataDescriptorWithoutSig?: boolean;
  /** Force this entry's local header offset to overlap another entry (for zbsm-style bomb tests). */
  localHeaderOffsetOverride?: number;
}

export interface ZipBuildOpts {
  eocdComment?: Buffer;
  diskNumber?: number;
  cdStartDisk?: number;
  entriesOnDiskOverride?: number;
  totalEntriesOverride?: number;
  cdOffsetOverride?: number;
  cdSizeOverride?: number;
  prependZip64Locator?: boolean;
  trailingJunk?: Buffer;
}

function crc32(buf: Buffer): number {
  return zlib.crc32(buf) >>> 0;
}

export function buildSyntheticZip(entries: readonly ZipEntrySpec[], opts: ZipBuildOpts = {}): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const spec of entries) {
    const rawData = typeof spec.data === 'string' ? Buffer.from(spec.data, 'utf8') : spec.data;
    const method = spec.method ?? 8;
    const compressed =
      spec.rawCompressedOverride ??
      (method === 0 ? rawData : zlib.deflateRawSync(rawData, { level: 9 }));

    const crc = spec.crcOverride ?? crc32(rawData);
    const compSize = spec.compSizeOverride ?? compressed.length;
    const uncompSize = spec.uncompSizeOverride ?? rawData.length;
    const flags = (spec.flags ?? 0) | (spec.useDataDescriptor ? 0x0008 : 0);

    const nameBuf = Buffer.from(spec.name, 'utf8');
    const lfhNameBuf = spec.lfhNameOverride ? Buffer.from(spec.lfhNameOverride, 'utf8') : nameBuf;
    const lfhExtra = spec.lfhExtra ?? Buffer.alloc(0);
    const cdExtra = spec.cdExtra ?? Buffer.alloc(0);

    const actualLocalOffset = spec.localHeaderOffsetOverride ?? offset;

    if (spec.localHeaderOffsetOverride === undefined) {
      const lfh = Buffer.alloc(30);
      lfh.writeUInt32LE(0x04034b50, 0);
      lfh.writeUInt16LE(20, 4);
      lfh.writeUInt16LE(spec.lfhFlagsOverride ?? flags, 6);
      lfh.writeUInt16LE(method, 8);
      lfh.writeUInt16LE(0, 10);
      lfh.writeUInt16LE(0, 12);
      lfh.writeUInt32LE(spec.lfhCrcOverride ?? (spec.useDataDescriptor ? 0 : crc), 14);
      lfh.writeUInt32LE(spec.lfhCompSizeOverride ?? (spec.useDataDescriptor ? 0 : compSize), 18);
      lfh.writeUInt32LE(spec.lfhUncompSizeOverride ?? (spec.useDataDescriptor ? 0 : uncompSize), 22);
      lfh.writeUInt16LE(lfhNameBuf.length, 26);
      lfh.writeUInt16LE(lfhExtra.length, 28);

      const parts = [lfh, lfhNameBuf, lfhExtra, compressed];
      if (spec.useDataDescriptor) {
        if (spec.dataDescriptorWithoutSig) {
          const dd = Buffer.alloc(12);
          dd.writeUInt32LE(crc, 0);
          dd.writeUInt32LE(compSize, 4);
          dd.writeUInt32LE(uncompSize, 8);
          parts.push(dd);
        } else {
          const dd = Buffer.alloc(16);
          dd.writeUInt32LE(0x08074b50, 0);
          dd.writeUInt32LE(crc, 4);
          dd.writeUInt32LE(compSize, 8);
          dd.writeUInt32LE(uncompSize, 12);
          parts.push(dd);
        }
      }
      const chunk = Buffer.concat(parts);
      localParts.push(chunk);
      offset += chunk.length;
    }

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(spec.versionMadeBy ?? 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compSize, 20);
    cd.writeUInt32LE(uncompSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(cdExtra.length, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(spec.externalAttrs ?? 0, 38);
    cd.writeUInt32LE(actualLocalOffset, 42);
    cdParts.push(Buffer.concat([cd, nameBuf, cdExtra]));
  }

  const localBuf = Buffer.concat(localParts);
  const cdBuf = Buffer.concat(cdParts);
  const cdOffset = opts.cdOffsetOverride ?? localBuf.length;
  const cdSize = opts.cdSizeOverride ?? cdBuf.length;

  const zip64Loc = opts.prependZip64Locator
    ? (() => {
        const b = Buffer.alloc(20);
        b.writeUInt32LE(0x07064b50, 0);
        return b;
      })()
    : Buffer.alloc(0);

  const comment = opts.eocdComment ?? Buffer.alloc(0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(opts.diskNumber ?? 0, 4);
  eocd.writeUInt16LE(opts.cdStartDisk ?? 0, 6);
  eocd.writeUInt16LE(opts.entriesOnDiskOverride ?? entries.length, 8);
  eocd.writeUInt16LE(opts.totalEntriesOverride ?? entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(comment.length, 20);

  return Buffer.concat([
    localBuf,
    cdBuf,
    zip64Loc,
    eocd,
    comment,
    opts.trailingJunk ?? Buffer.alloc(0),
  ]);
}

export function buildSyntheticDocx(opts: {
  title?: string;
  bodyXml: string;
  relsXml?: string;
  footnotesXml?: string;
  numberingXml?: string;
  extraEntries?: readonly ZipEntrySpec[];
}): Buffer {
  const entries: ZipEntrySpec[] = [
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    },
    {
      name: 'word/document.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${opts.bodyXml}</w:body></w:document>`,
    },
  ];
  if (opts.title) {
    entries.push({
      name: 'docProps/core.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${opts.title}</dc:title></cp:coreProperties>`,
    });
  }
  if (opts.relsXml) {
    entries.push({ name: 'word/_rels/document.xml.rels', data: opts.relsXml });
  }
  if (opts.footnotesXml) {
    entries.push({ name: 'word/footnotes.xml', data: opts.footnotesXml });
  }
  if (opts.numberingXml) {
    entries.push({ name: 'word/numbering.xml', data: opts.numberingXml });
  }
  if (opts.extraEntries) {
    entries.push(...opts.extraEntries);
  }
  return buildSyntheticZip(entries);
}

export function buildSyntheticXlsx(opts: {
  title?: string;
  sheets: Array<{ name: string; rowsXml: string }>;
  sharedStrings?: readonly string[];
  /** Raw `xl/styles.xml`; adds the styles relationship when set. */
  stylesXml?: string;
  /** Archive path and relationship target of the styles part, when not `xl/styles.xml`. */
  stylesPath?: string;
  /** Raw `<workbookPr/>` element. */
  workbookPrXml?: string;
  extraEntries?: readonly ZipEntrySpec[];
}): Buffer {
  const entries: ZipEntrySpec[] = [
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    },
    {
      name: 'xl/workbook.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${opts.workbookPrXml ?? ''}<sheets>${opts.sheets.map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${opts.sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}${opts.stylesXml ? `<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="/${opts.stylesPath ?? 'xl/styles.xml'}"/>` : ''}</Relationships>`,
    },
  ];
  if (opts.title) {
    entries.push({
      name: 'docProps/core.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${opts.title}</dc:title></cp:coreProperties>`,
    });
  }
  if (opts.sharedStrings && opts.sharedStrings.length > 0) {
    entries.push({
      name: 'xl/sharedStrings.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${opts.sharedStrings.map((s) => `<si><t>${s}</t></si>`).join('')}</sst>`,
    });
  }
  if (opts.stylesXml) {
    entries.push({ name: opts.stylesPath ?? 'xl/styles.xml', data: opts.stylesXml });
  }
  for (let i = 0; i < opts.sheets.length; i++) {
    entries.push({
      name: `xl/worksheets/sheet${i + 1}.xml`,
      data: `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${opts.sheets[i]!.rowsXml}</sheetData></worksheet>`,
    });
  }
  entries.push(...(opts.extraEntries ?? []));
  return buildSyntheticZip(entries);
}

export function buildSyntheticPptx(opts: {
  title?: string;
  slides: Array<{
    id: number;
    slideXml: string;
    notesXml?: string;
    /** SmartArt data parts, each named by the relationship id a `<dgm:relIds r:dm>` points at. */
    diagrams?: ReadonlyArray<{ relId: string; dataXml?: string }>;
  }>;
  /** Presentation order (slide numbers 1..N) — lets tests verify presentation.xml ordering over filename sorting! */
  slideOrder?: readonly number[];
  extraEntries?: readonly ZipEntrySpec[];
}): Buffer {
  const order = opts.slideOrder ?? opts.slides.map((s) => s.id);
  const entries: ZipEntrySpec[] = [
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    },
    {
      name: 'ppt/presentation.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst>${order.map((id) => `<p:sldId id="${255 + id}" r:id="rId${id}"/>`).join('')}</p:sldIdLst></p:presentation>`,
    },
    {
      name: 'ppt/_rels/presentation.xml.rels',
      data: `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${opts.slides.map((s) => `<Relationship Id="rId${s.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${s.id}.xml"/>`).join('')}</Relationships>`,
    },
  ];
  if (opts.title) {
    entries.push({
      name: 'docProps/core.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${opts.title}</dc:title></cp:coreProperties>`,
    });
  }
  for (const s of opts.slides) {
    entries.push({
      name: `ppt/slides/slide${s.id}.xml`,
      data: s.slideXml,
    });
    const relationships = [
      ...(s.notesXml
        ? [`<Relationship Id="rIdN1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${s.id}.xml"/>`]
        : []),
      ...(s.diagrams ?? []).map((d) => `<Relationship Id="${d.relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramData" Target="../diagrams/${d.relId}.xml"/>`),
    ];
    if (relationships.length > 0) {
      entries.push({
        name: `ppt/slides/_rels/slide${s.id}.xml.rels`,
        data: `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships.join('')}</Relationships>`,
      });
    }
    for (const d of s.diagrams ?? []) {
      if (d.dataXml) entries.push({ name: `ppt/diagrams/${d.relId}.xml`, data: d.dataXml });
    }
    if (s.notesXml) {
      entries.push({
        name: `ppt/notesSlides/notesSlide${s.id}.xml`,
        data: s.notesXml,
      });
    }
  }
  entries.push(...(opts.extraEntries ?? []));
  return buildSyntheticZip(entries);
}

function isoBox(type: string, payload: Buffer): Buffer {
  const hdr = Buffer.alloc(8);
  hdr.writeUInt32BE(8 + payload.length, 0);
  hdr.write(type, 4, 4, 'latin1');
  return Buffer.concat([hdr, payload]);
}

function fullBox(type: string, version: number, flags: number, payload: Buffer): Buffer {
  const vf = Buffer.alloc(4);
  vf.writeUInt8(version, 0);
  vf.writeUInt8((flags >> 16) & 0xff, 1);
  vf.writeUInt8((flags >> 8) & 0xff, 2);
  vf.writeUInt8(flags & 0xff, 3);
  return isoBox(type, Buffer.concat([vf, payload]));
}

export function buildSyntheticIsobmff(opts: {
  majorBrand: string;
  compatibleBrands?: readonly string[];
  ispes?: ReadonlyArray<{ width: number; height: number }>;
  grid?: {
    rows: number;
    cols: number;
    outWidth: number;
    outHeight: number;
    tileWidth: number;
    tileHeight: number;
  };
  includeMoov?: boolean;
}): Buffer {
  const compat = opts.compatibleBrands ?? ['mif1', opts.majorBrand];
  const ftypPayload = Buffer.alloc(8 + compat.length * 4);
  ftypPayload.write(opts.majorBrand, 0, 4, 'latin1');
  ftypPayload.writeUInt32BE(0, 4);
  compat.forEach((b, i) => ftypPayload.write(b, 8 + i * 4, 4, 'latin1'));
  const ftyp = isoBox('ftyp', ftypPayload);

  const metaChildren: Buffer[] = [];
  const pitmPayload = Buffer.alloc(2);
  pitmPayload.writeUInt16BE(1, 0);
  metaChildren.push(fullBox('pitm', 0, 0, pitmPayload));

  const ipcoBoxes: Buffer[] = [];
  for (const dim of opts.ispes ?? []) {
    const p = Buffer.alloc(8);
    p.writeUInt32BE(dim.width, 0);
    p.writeUInt32BE(dim.height, 4);
    ipcoBoxes.push(fullBox('ispe', 0, 0, p));
  }

  if (opts.grid) {
    const g = opts.grid;
    // Item 1 = 'grid', Item 2 = 'hvc1' tile.
    const infe1 = fullBox('infe', 2, 0, Buffer.concat([Buffer.from([0, 1, 0, 0]), Buffer.from('grid', 'latin1'), Buffer.from([0])]));
    const infe2 = fullBox('infe', 2, 0, Buffer.concat([Buffer.from([0, 2, 0, 0]), Buffer.from('hvc1', 'latin1'), Buffer.from([0])]));
    const iinfCount = Buffer.alloc(2);
    iinfCount.writeUInt16BE(2, 0);
    metaChildren.push(fullBox('iinf', 0, 0, Buffer.concat([iinfCount, infe1, infe2])));

    // iref dimg: item 1 -> item 2
    const dimgPayload = Buffer.alloc(6);
    dimgPayload.writeUInt16BE(1, 0);
    dimgPayload.writeUInt16BE(1, 2);
    dimgPayload.writeUInt16BE(2, 4);
    metaChildren.push(fullBox('iref', 0, 0, isoBox('dimg', dimgPayload)));

    // Tile ispe as next property
    const tileP = Buffer.alloc(8);
    tileP.writeUInt32BE(g.tileWidth, 0);
    tileP.writeUInt32BE(g.tileHeight, 4);
    ipcoBoxes.push(fullBox('ispe', 0, 0, tileP));
    const tilePropIdx = ipcoBoxes.length;

    // ipma associating item 2 with tilePropIdx
    const ipmaPayload = Buffer.alloc(4 + 2 + 1 + 1);
    ipmaPayload.writeUInt32BE(1, 0);
    ipmaPayload.writeUInt16BE(2, 4);
    ipmaPayload.writeUInt8(1, 6);
    ipmaPayload.writeUInt8(tilePropIdx & 0x7f, 7);
    metaChildren.push(isoBox('iprp', Buffer.concat([isoBox('ipco', Buffer.concat(ipcoBoxes)), fullBox('ipma', 0, 0, ipmaPayload)])));

    // ImageGrid payload stored in idat (construction_method=1)
    const use32 = g.outWidth > 65535 || g.outHeight > 65535;
    const gridPayload = Buffer.alloc(use32 ? 12 : 8);
    gridPayload.writeUInt8(0, 0); // version
    gridPayload.writeUInt8(use32 ? 1 : 0, 1); // flags
    gridPayload.writeUInt8(g.rows - 1, 2);
    gridPayload.writeUInt8(g.cols - 1, 3);
    if (use32) {
      gridPayload.writeUInt32BE(g.outWidth, 4);
      gridPayload.writeUInt32BE(g.outHeight, 8);
    } else {
      gridPayload.writeUInt16BE(g.outWidth, 4);
      gridPayload.writeUInt16BE(g.outHeight, 6);
    }
    metaChildren.push(isoBox('idat', gridPayload));

    // iloc version 1: offset_size=4, length_size=4, base_offset_size=0, index_size=0; item 1 construction_method=1
    const ilocBuf = Buffer.alloc(2 + 2 + 2 + 2 + 2 + 2 + 4 + 4);
    let p = 0;
    ilocBuf.writeUInt8(0x44, p++); // offset=4, length=4
    ilocBuf.writeUInt8(0x00, p++); // base=0, index=0
    ilocBuf.writeUInt16BE(1, p); p += 2; // item_count
    ilocBuf.writeUInt16BE(1, p); p += 2; // item_ID
    ilocBuf.writeUInt16BE(1, p); p += 2; // construction_method = 1 (idat)
    ilocBuf.writeUInt16BE(0, p); p += 2; // data_reference_index
    ilocBuf.writeUInt16BE(1, p); p += 2; // extent_count
    ilocBuf.writeUInt32BE(0, p); p += 4; // extent_offset
    ilocBuf.writeUInt32BE(gridPayload.length, p); p += 4; // extent_length
    metaChildren.push(fullBox('iloc', 1, 0, ilocBuf));
  } else if (ipcoBoxes.length > 0) {
    metaChildren.push(isoBox('iprp', isoBox('ipco', Buffer.concat(ipcoBoxes))));
  }

  const meta = fullBox('meta', 0, 0, Buffer.concat(metaChildren));
  const parts = [ftyp, meta];
  if (opts.includeMoov) {
    parts.push(isoBox('moov', Buffer.alloc(0)));
  }
  return Buffer.concat(parts);
}
