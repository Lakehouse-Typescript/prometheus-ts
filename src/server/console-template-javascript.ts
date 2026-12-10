export type JsMode = 'code' | 'line-comment' | 'block-comment' | 'regex' | 'single' | 'double' | 'template';
export type JsTemplateFrame = { inExpression: boolean; braceDepth: number };
export type JsState = {
  mode: JsMode;
  escaped: boolean;
  regexClass: boolean;
  canStartRegex: boolean;
  skipNextCharacter: boolean;
  word: string;
  templates: JsTemplateFrame[];
};
export type CssState = {
  mode: 'code' | 'comment' | 'single' | 'double';
  escaped: boolean;
  skipNextCharacter: boolean;
  inUrl: boolean;
  urlDepth: number;
  word: string;
};

const SCRIPT_EXPRESSION_KEYWORDS = new Set([
  'await', 'case', 'delete', 'do', 'else', 'in', 'instanceof', 'new', 'of', 'return', 'throw',
  'typeof', 'void', 'yield',
]);

export function newJsState(): JsState {
  return { mode: 'code', escaped: false, regexClass: false, canStartRegex: true, skipNextCharacter: false, word: '', templates: [] };
}

export function newCssState(): CssState {
  return { mode: 'code', escaped: false, skipNextCharacter: false, inUrl: false, urlDepth: 0, word: '' };
}

export function jsSignature(state: JsState): string {
  return JSON.stringify({
    mode: state.mode,
    escaped: state.escaped,
    regexClass: state.regexClass,
    canStartRegex: state.canStartRegex,
    word: state.word,
    templates: state.templates,
  });
}

export function cssSignature(state: CssState): string {
  return JSON.stringify(state);
}

export function isHtmlSpace(character: string): boolean {
  return character === ' ' || character === '\n' || character === '\r' || character === '\t' || character === '\f';
}

function advanceJavaScriptComment(state: JsState, character: string, next: string): boolean {
  if (state.mode === 'line-comment') {
    if (character === '\n' || character === '\r') {
      state.mode = 'code';
    }
    return true;
  }
  if (state.mode === 'block-comment') {
    if (character === '*' && next === '/') {
      state.mode = 'code';
      state.skipNextCharacter = true;
    }
    return true;
  }
  return false;
}

function advanceJavaScriptRegex(state: JsState, character: string): void {
  if (state.escaped) {
    state.escaped = false;
  } else if (character === '\\') {
    state.escaped = true;
  } else if (character === '[') {
    state.regexClass = true;
  } else if (character === ']') {
    state.regexClass = false;
  } else if (character === '/' && !state.regexClass) {
    state.mode = 'code';
    state.canStartRegex = false;
  }
}

function advanceJavaScriptString(state: JsState, character: string): void {
  if (state.escaped) {
    state.escaped = false;
  } else if (character === '\\') {
    state.escaped = true;
  } else if ((state.mode === 'single' && character === "'") || (state.mode === 'double' && character === '"')) {
    state.mode = 'code';
    state.canStartRegex = false;
  }
}

function advanceJavaScriptTemplate(state: JsState, character: string, next: string): void {
  if (state.escaped) {
    state.escaped = false;
  } else if (character === '\\') {
    state.escaped = true;
  } else if (character === '`') {
    state.templates.pop();
    state.mode = 'code';
    state.canStartRegex = false;
  } else if (character === '$' && next === '{') {
    const frame = state.templates.at(-1);
    if (frame) {
      frame.inExpression = true;
      frame.braceDepth = 0;
    }
    state.mode = 'code';
    state.canStartRegex = true;
    state.skipNextCharacter = true;
  }
}

function updateTemplateExpression(state: JsState, character: string): boolean {
  const frame = state.templates.at(-1);
  if (!frame?.inExpression) {
    return false;
  }
  if (character === '{') {
    frame.braceDepth += 1;
    return false;
  }
  if (character !== '}') {
    return false;
  }
  if (frame.braceDepth === 0) {
    frame.inExpression = false;
    state.mode = 'template';
    return true;
  }
  frame.braceDepth -= 1;
  return false;
}

function advanceJavaScriptCode(state: JsState, character: string, next: string): void {
  if (/[\p{L}\p{N}_$]/u.test(character)) {
    state.word += character;
    return;
  }
  if (state.word) {
    state.canStartRegex = SCRIPT_EXPRESSION_KEYWORDS.has(state.word);
    state.word = '';
  }
  if (isHtmlSpace(character) || updateTemplateExpression(state, character)) {
    return;
  }
  if (character === "'") {
    state.mode = 'single';
    state.canStartRegex = false;
  } else if (character === '"') {
    state.mode = 'double';
    state.canStartRegex = false;
  } else if (character === '`') {
    state.templates.push({ inExpression: false, braceDepth: 0 });
    state.mode = 'template';
  } else if (character === '/' && (next === '/' || next === '*')) {
    state.mode = next === '/' ? 'line-comment' : 'block-comment';
    state.skipNextCharacter = true;
  } else if (character === '/' && state.canStartRegex) {
    state.mode = 'regex';
    state.regexClass = false;
  } else if ('/=!&|+-*%^~?:,;([{'.includes(character)) {
    state.canStartRegex = true;
  } else if (')]}'.includes(character)) {
    state.canStartRegex = false;
  } else if (character === '.') {
    state.canStartRegex = false;
  }
}

function advanceJavaScriptCharacter(state: JsState, character: string, next: string): void {
  if (advanceJavaScriptComment(state, character, next)) {
    return;
  }
  if (state.mode === 'regex') {
    advanceJavaScriptRegex(state, character);
  } else if (state.mode === 'single' || state.mode === 'double') {
    advanceJavaScriptString(state, character);
  } else if (state.mode === 'template') {
    advanceJavaScriptTemplate(state, character, next);
  } else {
    advanceJavaScriptCode(state, character, next);
  }
}

export function advanceJs(state: JsState, input: string, lookahead = ''): void {
  const value = state.skipNextCharacter ? input.slice(1) : input;
  state.skipNextCharacter = false;
  for (let index = 0; index < value.length; index += 1) {
    advanceJavaScriptCharacter(state, value.charAt(index), lookahead);
  }
}

function advanceCssComment(state: CssState, character: string, next: string): boolean {
  if (state.mode !== 'comment') {
    return false;
  }
  if (character === '*' && next === '/') {
    state.mode = 'code';
    state.skipNextCharacter = true;
  }
  return true;
}

function advanceCssString(state: CssState, character: string): boolean {
  if (state.mode !== 'single' && state.mode !== 'double') {
    return false;
  }
  if (state.escaped) {
    state.escaped = false;
  } else if (character === '\\') {
    state.escaped = true;
  } else if ((state.mode === 'single' && character === "'") || (state.mode === 'double' && character === '"')) {
    state.mode = 'code';
  }
  return true;
}

function updateCssUrl(state: CssState, character: string): void {
  if (/[A-Za-z_-]/u.test(character)) {
    state.word += character.toLowerCase();
    return;
  }
  if (state.word === 'url' && character === '(') {
    state.inUrl = true;
    state.urlDepth = 0;
  }
  state.word = '';
  if (!state.inUrl) {
    return;
  }
  if (character === '(') {
    state.urlDepth += 1;
  } else if (character === ')') {
    state.urlDepth -= 1;
    if (state.urlDepth <= 0) {
      state.inUrl = false;
    }
  }
}

function advanceCssCharacter(state: CssState, character: string, next: string): void {
  if (advanceCssComment(state, character, next) || advanceCssString(state, character)) {
    return;
  }
  if (character === '/' && next === '*') {
    state.mode = 'comment';
    state.skipNextCharacter = true;
    return;
  }
  updateCssUrl(state, character);
  if (character === "'") {
    state.mode = 'single';
  } else if (character === '"') {
    state.mode = 'double';
  }
}

export function advanceCss(state: CssState, input: string, lookahead = ''): void {
  const value = state.skipNextCharacter ? input.slice(1) : input;
  state.skipNextCharacter = false;
  for (let index = 0; index < value.length; index += 1) {
    advanceCssCharacter(state, value.charAt(index), lookahead);
  }
}
