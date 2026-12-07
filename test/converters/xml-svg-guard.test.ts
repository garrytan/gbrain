import { describe, expect, test } from 'bun:test';
import {
  assertPassiveSvg,
  DocumentConversionError,
  extractSafeSvgText,
  parseXmlSafe,
  resolveConversionLimits,
} from '../../src/core/converters/index.ts';

describe('parseXmlSafe — Stage 2 XXE-proof XML parser', () => {
  test('parses valid UTF-8 XML with entities, CDATA, comments, and numeric refs', () => {
    const xml = Buffer.from(
      '<?xml version="1.0" encoding="UTF-8"?>\n<!-- comment --><root attr="a &amp; b">Hello &lt;world&gt; &#65; &#x42;<![CDATA[<raw>&notEntity;]]></root>',
      'utf8',
    );
    const root = parseXmlSafe(xml);
    expect(root.tag).toBe('root');
    expect(root.attrs.attr).toBe('a & b');
    expect(root.children.join('')).toBe('Hello <world> A B<raw>&notEntity;');
  });

  test('rejects DOCTYPE and ENTITY billion-laughs / XXE payloads', () => {
    const billionLaughs = Buffer.from(
      `<?xml version="1.0"?>
<!DOCTYPE lolz [
  <!ENTITY lol "lol">
  <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
]>
<lolz>&lol2;</lolz>`,
      'utf8',
    );
    const xxe = Buffer.from(
      `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY ext SYSTEM "file:///etc/passwd">]><foo>&ext;</foo>`,
      'utf8',
    );
    const customEntity = Buffer.from('<root>&undeclared;</root>', 'utf8');
    const piAttack = Buffer.from('<?xml version="1.0"?><?xml-stylesheet type="text/xsl" href="http://evil.example/x.xsl"?><root/>', 'utf8');

    for (const payload of [billionLaughs, xxe, customEntity, piAttack]) {
      expect(() => parseXmlSafe(payload)).toThrow(DocumentConversionError);
    }
  });

  test('rejects UTF-16LE/BE BOM and BOM-less UTF-16 smuggling', () => {
    const utf16leBom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<svg><script>alert(1)</script></svg>', 'utf16le')]);
    const utf16beBom = Buffer.from([0xfe, 0xff, 0x00, 0x3c, 0x00, 0x73, 0x00, 0x76, 0x00, 0x67, 0x00, 0x3e]);
    const bomlessUtf16 = Buffer.from('<svg/>', 'utf16le'); // contains NUL bytes!
    const declaredUtf16 = Buffer.from('<?xml version="1.0" encoding="UTF-16"?><root/>', 'utf8');

    for (const buf of [utf16leBom, utf16beBom, bomlessUtf16, declaredUtf16]) {
      try {
        parseXmlSafe(buf);
        throw new Error('expected encoding refusal');
      } catch (err) {
        expect(err).toBeInstanceOf(DocumentConversionError);
        expect((err as DocumentConversionError).code).toBe('document_unreadable');
      }
    }
  });

  test('enforces XML depth, node count, and attribute caps', () => {
    const deep = Buffer.from('<a>'.repeat(70) + '</a>'.repeat(70), 'utf8');
    expect(() => parseXmlSafe(deep)).toThrow(/depth/);

    const manyAttrs = Buffer.from(
      `<root ${Array.from({ length: 130 }, (_, i) => `a${i}="1"`).join(' ')}/>`,
      'utf8',
    );
    expect(() => parseXmlSafe(manyAttrs)).toThrow(/128 attributes/);

    const manyNodes = Buffer.from(`<root>${'<n/>'.repeat(150)}</root>`, 'utf8');
    const tight = resolveConversionLimits({ maxXmlNodes: 100 });
    expect(() => parseXmlSafe(manyNodes, tight)).toThrow(/node limit/);
  });
});

describe('svg-guard — Choice D1 safe extraction & passive SVG allowlist', () => {
  test('extractSafeSvgText strips <script>, <svg:script>, on*, <animate>, javascript: and keeps safe draw.io/Mermaid <foreignObject> labels', () => {
    const svg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg" onload="fetch('https://evil.example')">
        <title>Architecture Flow</title>
        <desc>Service boundaries for acme-example</desc>
        <script>alert("xss1")</script>
        <svg:script>alert("xss2")</svg:script>
        <animate attributeName="href" to="javascript:alert(3)"/>
        <a href="javascript:alert(4)" onclick="steal()"><text>API Gateway</text></a>
        <foreignObject width="200" height="80">
          <div xmlns="http://www.w3.org/1999/xhtml" onmouseover="evil()">
            <script>evilForeign()</script>
            <span>Auth Service</span>
            <p>Postgres Primary</p>
          </div>
        </foreignObject>
      </svg>`,
      'utf8',
    );

    const extracted = extractSafeSvgText(svg);
    expect(extracted.title).toBe('Architecture Flow');
    expect(extracted.markdown).toContain('Architecture Flow');
    expect(extracted.markdown).toContain('Service boundaries for acme-example');
    expect(extracted.markdown).toContain('API Gateway');
    expect(extracted.markdown).toContain('Auth Service');
    expect(extracted.markdown).toContain('Postgres Primary');
    // Zero script, event handler, javascript:, or raw SVG/HTML tags leak into Markdown!
    expect(extracted.markdown).not.toContain('alert(');
    expect(extracted.markdown).not.toContain('evilForeign');
    expect(extracted.markdown).not.toContain('javascript:');
    expect(extracted.markdown).not.toContain('onload');
    expect(extracted.markdown).not.toContain('<script');
    expect(extracted.markdown).not.toContain('<svg');
    expect(extracted.strippedActiveConstructs).toContain('element:script');
    expect(extracted.strippedActiveConstructs).toContain('element:animate');
    expect(extracted.strippedActiveConstructs).toContain('attr:onload');
    expect(extracted.strippedActiveConstructs).toContain('uri:dangerous');
  });

  test('rejects DOCTYPE/ENTITY in SVG with svg_active_content', () => {
    const xxeSvg = Buffer.from(
      '<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"><text>&x;</text></svg>',
      'utf8',
    );
    try {
      extractSafeSvgText(xxeSvg);
      throw new Error('expected svg_active_content');
    } catch (err) {
      expect(err).toBeInstanceOf(DocumentConversionError);
      expect((err as DocumentConversionError).code).toBe('svg_active_content');
    }
  });

  test('assertPassiveSvg enforces strict allowlist and allows benign passive SVG', () => {
    const benign = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g1"/></defs><rect width="10" height="10" fill="url(#g1)"/><use href="#g1"/><text>Safe</text></svg>',
      'utf8',
    );
    expect(() => assertPassiveSvg(benign)).not.toThrow();

    const activeCases = [
      '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg"><svg:script>1</svg:script></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" onload="x()"/>',
      '<svg xmlns="http://www.w3.org/2000/svg"><animate attributeName="x"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>hi</div></foreignObject></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><use href="https://evil.example/a.svg#x"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect style="background:url(https://evil.example/track)"/></svg>',
    ];
    for (const raw of activeCases) {
      try {
        assertPassiveSvg(Buffer.from(raw, 'utf8'));
        throw new Error(`expected passive SVG refusal for ${raw}`);
      } catch (err) {
        expect(err).toBeInstanceOf(DocumentConversionError);
        expect((err as DocumentConversionError).code).toBe('svg_active_content');
      }
    }
  });
});
