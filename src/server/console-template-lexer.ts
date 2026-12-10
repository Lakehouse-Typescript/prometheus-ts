import { isHtmlSpace, type CssState, type JsState } from './console-template-javascript.js';
import { URL_ATTRIBUTES, type HtmlState } from './console-template-html.js';

export type ConsoleContext =
  | 'html' | 'attribute-double' | 'attribute-single' | 'attribute-unquoted'
  | 'url-double' | 'url-single' | 'url-unquoted'
  | 'javascript' | 'javascript-attribute-double' | 'javascript-attribute-unquoted'
  | 'javascript-attribute-single'
  | 'javascript-string-single' | 'javascript-string-double' | 'javascript-string-template'
  | 'javascript-attribute-string-single' | 'javascript-attribute-string-double'
  | 'javascript-attribute-string-template'
  | 'css' | 'css-attribute-double' | 'css-attribute-unquoted'
  | 'css-string-single' | 'css-string-double'
  | 'css-attribute-string-single' | 'css-attribute-string-double';

export type TemplateToken =
  | { kind: 'text'; value: string }
  | { kind: 'action'; value: string; leftTrim: boolean; rightTrim: boolean };

export function actionEnd(source: string, start: number): number {
  let quote = '';
  let escaped = false;
  let comment = false;
  for (let index = start + 2; index < source.length - 1; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (comment) {
      if (character === '*' && next === '/') {
        comment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\' && quote !== '`') {
        escaped = true;
      } else if (character === quote) {
        quote = '';
      }
      continue;
    }
    if (character === '/' && next === '*') {
      comment = true;
      index += 1;
      continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      quote = character;
      continue;
    }
    if (character === '}' && next === '}') {
      return index;
    }
  }
  throw new TypeError('Console template contains an unterminated {{ action }}');
}

function tokenAt(source: string, start: number): { token: TemplateToken; next: number } {
  const close = actionEnd(source, start);
  let value = source.slice(start + 2, close);
  const leftTrim = value.startsWith('-') && isHtmlSpace(value[1] ?? '');
  if (leftTrim) {
    value = value.slice(1);
  }
  const rightTrim = /\s-$/u.test(value);
  if (rightTrim) {
    value = value.slice(0, -1);
  }
  return {
    token: { kind: 'action', value, leftTrim, rightTrim },
    next: close + 2,
  };
}

function appendText(tokens: TemplateToken[], value: string): void {
  if (value) {
    tokens.push({ kind: 'text', value });
  }
}

function applyTrimMarkers(tokens: TemplateToken[]): void {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token?.kind !== 'action') {
      continue;
    }
    if (token.leftTrim) {
      const previous = tokens[index - 1];
      if (previous?.kind === 'text') {
        tokens[index - 1] = { ...previous, value: previous.value.replace(/\s+$/u, '') };
      }
    }
    if (token.rightTrim) {
      const next = tokens[index + 1];
      if (next?.kind === 'text') {
        tokens[index + 1] = { ...next, value: next.value.replace(/^\s+/u, '') };
      }
    }
  }
}

export function parseTemplateTokens(source: string): TemplateToken[] {
  const tokens: TemplateToken[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    const start = source.indexOf('{{', cursor);
    if (start < 0) {
      appendText(tokens, source.slice(cursor));
      break;
    }
    appendText(tokens, source.slice(cursor, start));
    const parsed = tokenAt(source, start);
    tokens.push(parsed.token);
    cursor = parsed.next;
  }
  applyTrimMarkers(tokens);
  return tokens;
}

export function jsContext(state: JsState, inAttribute: boolean): ConsoleContext {
  if (state.word) {
    throw new TypeError('Console interpolation splits a JavaScript identifier');
  }
  let context: ConsoleContext | undefined;
  if (state.mode === 'single') {
    context = 'javascript-string-single';
  } else if (state.mode === 'double') {
    context = 'javascript-string-double';
  } else if (state.mode === 'template') {
    context = 'javascript-string-template';
  } else if (state.mode === 'code') {
    context = 'javascript';
  }
  if (!context) {
    throw new TypeError('Console interpolation inside JavaScript comments or regular expressions is not supported');
  }
  if (!inAttribute) {
    return context;
  }
  if (context === 'javascript') {
    return 'javascript-attribute-double';
  }
  if (context === 'javascript-string-double') {
    return 'javascript-attribute-string-double';
  }
  if (context === 'javascript-string-single') {
    return 'javascript-attribute-string-single';
  }
  return 'javascript-attribute-string-template';
}

export function cssContext(state: CssState, inAttribute: boolean): ConsoleContext {
  if (state.mode === 'comment' || state.inUrl) {
    throw new TypeError('Console interpolation inside CSS comments and url() values is not supported');
  }
  if (state.mode === 'single') {
    return inAttribute ? 'css-attribute-string-single' : 'css-string-single';
  }
  if (state.mode === 'double') {
    return inAttribute ? 'css-attribute-string-double' : 'css-string-double';
  }
  if (state.word) {
    throw new TypeError('Console interpolation splits a CSS identifier');
  }
  return inAttribute ? 'css-attribute-double' : 'css';
}

type AttributeQuote = 'double' | 'single' | 'unquoted';

function attributeQuote(state: HtmlState): AttributeQuote {
  if (state.mode === 'attribute-double') {
    return 'double';
  }
  if (state.mode === 'attribute-single') {
    return 'single';
  }
  return 'unquoted';
}

function styleAttributeContext(state: HtmlState, quote: AttributeQuote): ConsoleContext {
  const context = cssContext(state.css, true);
  return quote === 'unquoted' && context === 'css-attribute-double'
    ? 'css-attribute-unquoted'
    : context;
}

function eventAttributeContext(state: HtmlState, quote: AttributeQuote): ConsoleContext {
  const context = jsContext(state.js, true);
  return quote === 'unquoted' && context === 'javascript-attribute-double'
    ? 'javascript-attribute-unquoted'
    : context;
}

function attributeContext(state: HtmlState, quote: AttributeQuote): ConsoleContext {
  if (state.attrName === 'srcdoc') {
    throw new TypeError('Console interpolation inside srcdoc requires a separate HTML document template');
  }
  if (state.attrName === 'style') {
    return styleAttributeContext(state, quote);
  }
  if (state.attrName.startsWith('on')) {
    return eventAttributeContext(state, quote);
  }
  if (URL_ATTRIBUTES.has(state.attrName)) {
    return `url-${quote}`;
  }
  if (state.attrName === 'srcset' || state.attrName === 'imagesrcset') {
    throw new TypeError('Console interpolation in srcset attributes requires explicit URL construction');
  }
  return `attribute-${quote}`;
}

function isAttributeValueMode(mode: HtmlState['mode']): boolean {
  return mode === 'attribute-double' || mode === 'attribute-single'
    || mode === 'attribute-unquoted' || mode === 'before-attribute-value';
}

export function actionContext(state: HtmlState): ConsoleContext {
  if (state.mode === 'data') {
    return 'html';
  }
  if (state.mode === 'raw') {
    if (state.rawTag === 'script') {
      return jsContext(state.js, false);
    }
    if (state.rawTag === 'style') {
      return cssContext(state.css, false);
    }
    if (state.rawTag === 'textarea' || state.rawTag === 'title' || state.rawTag === 'plaintext') {
      return 'html';
    }
  }
  if (isAttributeValueMode(state.mode)) {
    return attributeContext(state, attributeQuote(state));
  }
  if (state.mode === 'comment') {
    throw new TypeError('Console output inside HTML comments is not supported');
  }
  throw new TypeError('Console output in tag names, attribute names, or incomplete HTML tags is not supported');
}
