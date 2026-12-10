import {
  advanceCss,
  advanceJs,
  isHtmlSpace,
  newCssState,
  newJsState,
  type CssState,
  type JsState,
} from './console-template-javascript.js';

export type HtmlMode =
  | 'data' | 'raw' | 'comment' | 'declaration' | 'tag-open' | 'tag-name' | 'before-attribute'
  | 'attribute-name' | 'after-attribute-name' | 'before-attribute-value'
  | 'attribute-double' | 'attribute-single' | 'attribute-unquoted';
export type HtmlState = {
  mode: HtmlMode;
  tagName: string;
  attrName: string;
  closingTag: boolean;
  selfClosing: boolean;
  rawTag: string;
  js: JsState;
  css: CssState;
};

export const URL_ATTRIBUTES = new Set([
  'action', 'background', 'cite', 'data', 'formaction', 'href', 'longdesc', 'manifest', 'poster',
  'src', 'usemap', 'xlink:href',
]);
export const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'plaintext']);

export function newHtmlState(): HtmlState {
  return {
    mode: 'data',
    tagName: '',
    attrName: '',
    closingTag: false,
    selfClosing: false,
    rawTag: '',
    js: newJsState(),
    css: newCssState(),
  };
}

export function cloneHtmlState(state: HtmlState): HtmlState {
  return {
    ...state,
    js: { ...state.js, templates: state.js.templates.map((frame) => ({ ...frame })) },
    css: { ...state.css },
  };
}

function jsSignature(state: JsState): string {
  return JSON.stringify({
    mode: state.mode,
    escaped: state.escaped,
    regexClass: state.regexClass,
    canStartRegex: state.canStartRegex,
    word: state.word,
    templates: state.templates,
  });
}

function cssSignature(state: CssState): string {
  return JSON.stringify(state);
}

export function htmlSignature(state: HtmlState): string {
  const base = { mode: state.mode };
  if (state.mode === 'data' || state.mode === 'comment' || state.mode === 'declaration') {
    return JSON.stringify(base);
  }
  if (state.mode === 'raw') {
    let lexical = '';
    if (state.rawTag === 'script') {
      lexical = jsSignature(state.js);
    } else if (state.rawTag === 'style') {
      lexical = cssSignature(state.css);
    }
    return JSON.stringify({ ...base, rawTag: state.rawTag, lexical });
  }
  if (state.mode.startsWith('attribute-')) {
    let lexical = '';
    if (state.attrName.startsWith('on')) {
      lexical = jsSignature(state.js);
    } else if (state.attrName === 'style') {
      lexical = cssSignature(state.css);
    }
    return JSON.stringify({ ...base, tagName: state.tagName, attrName: state.attrName, lexical });
  }
  return JSON.stringify({
    ...base,
    tagName: state.tagName,
    attrName: state.attrName,
    closingTag: state.closingTag,
  });
}

export function finishTag(state: HtmlState): void {
  const tagName = state.tagName.toLowerCase();
  if (!state.closingTag && !state.selfClosing && RAW_TEXT_TAGS.has(tagName)) {
    state.mode = 'raw';
    state.rawTag = tagName;
    state.js = newJsState();
    state.css = newCssState();
  } else {
    state.mode = 'data';
    state.rawTag = '';
  }
  state.tagName = '';
  state.attrName = '';
  state.closingTag = false;
  state.selfClosing = false;
}

export function closingRawTextAt(value: string, index: number, tagName: string): number {
  const prefix = `</${tagName}`;
  if (value.slice(index, index + prefix.length).toLowerCase() !== prefix.toLowerCase()) {
    return 0;
  }
  const boundary = value[index + prefix.length] ?? '';
  if (boundary && !isHtmlSpace(boundary) && boundary !== '>' && boundary !== '/') {
    return 0;
  }
  return prefix.length;
}

function openDataMarkup(state: HtmlState, value: string, index: number): number {
  const next = value[index + 1] ?? '';
  if (value.startsWith('<!--', index)) {
    state.mode = 'comment';
    return index + 3;
  }
  if (next === '!' || next === '?') {
    state.mode = 'declaration';
    return index + 1;
  }
  state.mode = 'tag-open';
  state.tagName = '';
  state.attrName = '';
  state.closingTag = false;
  state.selfClosing = false;
  return index;
}

function advanceRawMarkup(state: HtmlState, value: string, index: number): number {
  const character = value.charAt(index);
  const next = value[index + 1] ?? '';
  const closingLength = state.rawTag === 'plaintext' ? 0 : closingRawTextAt(value, index, state.rawTag);
  if (closingLength > 0) {
    state.mode = 'tag-open';
    state.tagName = '';
    state.attrName = '';
    state.closingTag = true;
    state.selfClosing = false;
    return index + 1;
  }
  if (state.rawTag === 'script') {
    advanceJs(state.js, character, next);
  } else if (state.rawTag === 'style') {
    advanceCss(state.css, character, next);
  }
  return index;
}

function advanceTagOpen(state: HtmlState, character: string): void {
  if (character === '/') {
    state.closingTag = true;
    state.mode = 'tag-name';
  } else if (/[A-Za-z]/u.test(character)) {
    state.tagName = character.toLowerCase();
    state.mode = 'tag-name';
  } else if (character === '>') {
    state.mode = 'data';
  } else if (!isHtmlSpace(character)) {
    state.mode = 'declaration';
  }
}

function advanceTagName(state: HtmlState, character: string): void {
  if (isHtmlSpace(character)) {
    state.mode = 'before-attribute';
  } else if (character === '>') {
    finishTag(state);
  } else if (character === '/') {
    state.selfClosing = true;
  } else {
    state.tagName += character.toLowerCase();
  }
}

function advanceBeforeAttribute(state: HtmlState, character: string): void {
  if (isHtmlSpace(character)) {
    return;
  }
  if (character === '>') {
    finishTag(state);
  } else if (character === '/') {
    state.selfClosing = true;
  } else {
    state.attrName = character.toLowerCase();
    state.mode = 'attribute-name';
    state.selfClosing = false;
  }
}

function resetAttributeLexers(state: HtmlState): void {
  state.js = newJsState();
  state.css = newCssState();
}

function advanceAttributeName(state: HtmlState, character: string): void {
  if (isHtmlSpace(character)) {
    state.mode = 'after-attribute-name';
  } else if (character === '=') {
    state.mode = 'before-attribute-value';
    resetAttributeLexers(state);
  } else if (character === '>') {
    finishTag(state);
  } else {
    state.attrName += character.toLowerCase();
  }
}

function advanceAfterAttributeName(state: HtmlState, character: string): void {
  if (isHtmlSpace(character)) {
    return;
  }
  if (character === '=') {
    state.mode = 'before-attribute-value';
    resetAttributeLexers(state);
  } else if (character === '>') {
    finishTag(state);
  } else {
    state.attrName = character.toLowerCase();
    state.mode = 'attribute-name';
  }
}

function advanceBeforeAttributeValue(state: HtmlState, character: string): void {
  if (isHtmlSpace(character)) {
    return;
  }
  if (character === '"') {
    state.mode = 'attribute-double';
  } else if (character === "'") {
    state.mode = 'attribute-single';
  } else if (character === '>') {
    finishTag(state);
  } else {
    state.mode = 'attribute-unquoted';
  }
  if (state.mode.startsWith('attribute-')) {
    resetAttributeLexers(state);
  }
}

function advanceAttributeValue(state: HtmlState, character: string, next: string): void {
  if ((state.mode === 'attribute-double' && character === '"')
    || (state.mode === 'attribute-single' && character === "'")) {
    state.mode = 'before-attribute';
    state.attrName = '';
    return;
  }
  if (state.mode === 'attribute-unquoted' && (isHtmlSpace(character) || character === '>')) {
    if (character === '>') {
      finishTag(state);
    } else {
      state.mode = 'before-attribute';
      state.attrName = '';
    }
    return;
  }
  if (state.attrName.startsWith('on')) {
    advanceJs(state.js, character, next);
  } else if (state.attrName === 'style') {
    advanceCss(state.css, character, next);
  }
}

function advanceHtmlCharacter(state: HtmlState, value: string, index: number): number {
  const character = value.charAt(index);
  const next = value[index + 1] ?? '';
  switch (state.mode) {
    case 'data':
      return character === '<' ? openDataMarkup(state, value, index) : index;
    case 'raw':
      return advanceRawMarkup(state, value, index);
    case 'comment':
      if (value.startsWith('-->', index)) {
        state.mode = 'data';
        return index + 2;
      }
      return index;
    case 'declaration':
      if (character === '>') {
        state.mode = 'data';
      }
      return index;
    case 'tag-open':
      advanceTagOpen(state, character);
      return index;
    case 'tag-name':
      advanceTagName(state, character);
      return index;
    case 'before-attribute':
      advanceBeforeAttribute(state, character);
      return index;
    case 'attribute-name':
      advanceAttributeName(state, character);
      return index;
    case 'after-attribute-name':
      advanceAfterAttributeName(state, character);
      return index;
    case 'before-attribute-value':
      advanceBeforeAttributeValue(state, character);
      return index;
    default:
      advanceAttributeValue(state, character, next);
      return index;
  }
}

export function advanceHtml(state: HtmlState, value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    index = advanceHtmlCharacter(state, value, index);
  }
}
