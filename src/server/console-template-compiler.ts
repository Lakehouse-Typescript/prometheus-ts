import {
  actionContext,
  parseTemplateTokens,
  type TemplateToken,
} from './console-template-lexer.js';
import {
  advanceHtml,
  cloneHtmlState,
  htmlSignature,
  newHtmlState,
  type HtmlState,
} from './console-template-html.js';

const SHORTCUT_ACTIONS = '{{$rawParams := .RawParams}}{{$params := .Params}}{{$path := .Path}}{{$externalLabels := .ExternalLabels}}';

type ControlKind = 'if' | 'range' | 'with' | 'else' | 'end' | 'define' | 'block'
  | 'template' | 'break' | 'continue' | 'assignment' | 'comment' | 'output';
type ActionDetails = { kind: ControlKind; expression: string };
type BranchKind = 'if' | 'range' | 'with' | 'block';
type ControlFrame = {
  kind: BranchKind;
  entry: HtmlState;
  branchEnds: HtmlState[];
  hasElse: boolean;
  definitionDepth: number;
};
type DefinitionFrame = { entry: HtmlState; controlDepth: number };
type CompilerState = {
  html: HtmlState;
  controls: ControlFrame[];
  definitions: DefinitionFrame[];
  output: string;
};

function controlKind(body: string): ActionDetails {
  const trimmed = body.trim();
  const match = trimmed.match(/^(if|range|with|else|end|define|block|template|break|continue)\b/u);
  if (match?.[1]) {
    return { kind: match[1] as ControlKind, expression: trimmed.slice(match[1].length).trim() };
  }
  if (/^\$[\w$]*(?:\s*,\s*\$[\w$]*)*\s*(?::=|=)/u.test(trimmed)) {
    return { kind: 'assignment', expression: trimmed };
  }
  if (trimmed.startsWith('/*')) {
    return { kind: 'comment', expression: trimmed };
  }
  return { kind: 'output', expression: trimmed };
}

function formatAction(body: string, leftTrim: boolean, rightTrim: boolean): string {
  const prefix = leftTrim ? '- ' : '';
  const suffix = rightTrim ? ' -' : '';
  return `{{${prefix}${body.trim()}${suffix}}}`;
}

function appendAction(state: CompilerState, action: string): void {
  state.output += action;
}

function startDefinition(state: CompilerState, action: string): void {
  state.definitions.push({ entry: cloneHtmlState(state.html), controlDepth: state.controls.length });
  Object.assign(state.html, newHtmlState());
  state.output += action + SHORTCUT_ACTIONS;
}

function startControl(state: CompilerState, kind: BranchKind, action: string): void {
  if (kind === 'block' && state.html.mode !== 'data') {
    throw new TypeError('Console block actions must render in HTML text context');
  }
  state.controls.push({
    kind,
    entry: cloneHtmlState(state.html),
    branchEnds: [],
    hasElse: false,
    definitionDepth: state.definitions.length,
  });
  state.output += action + (kind === 'block' ? SHORTCUT_ACTIONS : '');
}

function processElseAction(state: CompilerState, action: string, expression: string): void {
  const frame = state.controls.at(-1);
  if (!frame || frame.definitionDepth !== state.definitions.length || frame.kind === 'block') {
    throw new TypeError('Console template has an else action outside an if, range, or with action');
  }
  frame.branchEnds.push(cloneHtmlState(state.html));
  Object.assign(state.html, cloneHtmlState(frame.entry));
  if (expression === '') {
    frame.hasElse = true;
  }
  appendAction(state, action);
}

function finishBlock(state: CompilerState, frame: ControlFrame): void {
  if (htmlSignature(state.html) !== htmlSignature(frame.entry)) {
    throw new TypeError('Console block must return to its starting HTML context');
  }
  Object.assign(state.html, cloneHtmlState(frame.entry));
}

function finishBranches(state: CompilerState, frame: ControlFrame): void {
  const branchEnds = [...frame.branchEnds, cloneHtmlState(state.html)];
  if (!frame.hasElse) {
    branchEnds.push(cloneHtmlState(frame.entry));
  }
  const expected = branchEnds[0];
  if (!expected || branchEnds.some((branch) => htmlSignature(branch) !== htmlSignature(expected))) {
    throw new TypeError('Console template branches leave different HTML contexts');
  }
  Object.assign(state.html, cloneHtmlState(expected));
}

function finishDefinition(state: CompilerState, definition: DefinitionFrame): void {
  if (htmlSignature(state.html) !== htmlSignature(newHtmlState())) {
    throw new TypeError('Console named templates must finish in HTML text context');
  }
  state.definitions.pop();
  Object.assign(state.html, cloneHtmlState(definition.entry));
}

function processEndAction(state: CompilerState, action: string): void {
  const frame = state.controls.at(-1);
  const definition = state.definitions.at(-1);
  if (frame && frame.definitionDepth === state.definitions.length) {
    state.controls.pop();
    if (frame.kind === 'block') {
      finishBlock(state, frame);
    } else {
      finishBranches(state, frame);
    }
  } else if (definition && definition.controlDepth === state.controls.length) {
    finishDefinition(state, definition);
  } else {
    appendAction(state, action);
    return;
  }
  appendAction(state, action);
}

function processOutputAction(
  state: CompilerState,
  token: Extract<TemplateToken, { kind: 'action' }>,
  expression: string,
): void {
  const context = actionContext(state.html);
  state.output += formatAction(
    `__prom_emit ${JSON.stringify(context)} (${expression})`,
    token.leftTrim,
    token.rightTrim,
  );
}

function processActionToken(state: CompilerState, token: Extract<TemplateToken, { kind: 'action' }>): void {
  const details = controlKind(token.value);
  const action = formatAction(token.value, token.leftTrim, token.rightTrim);
  switch (details.kind) {
    case 'comment':
    case 'assignment':
    case 'break':
    case 'continue':
      appendAction(state, action);
      return;
    case 'define':
      startDefinition(state, action);
      return;
    case 'if':
    case 'range':
    case 'with':
    case 'block':
      startControl(state, details.kind, action);
      return;
    case 'else':
      processElseAction(state, action, details.expression);
      return;
    case 'end':
      processEndAction(state, action);
      return;
    case 'template':
      if (state.html.mode !== 'data') {
        throw new TypeError('Named console templates can be invoked only in HTML text context');
      }
      appendAction(state, action);
      return;
    default:
      processOutputAction(state, token, details.expression);
  }
}

function processToken(state: CompilerState, token: TemplateToken): void {
  if (token.kind === 'text') {
    advanceHtml(state.html, token.value);
    state.output += token.value;
    return;
  }
  processActionToken(state, token);
}

export function compileConsoleTemplate(source: string): string {
  const state: CompilerState = {
    html: newHtmlState(),
    controls: [],
    definitions: [],
    output: SHORTCUT_ACTIONS,
  };
  for (const token of parseTemplateTokens(source)) {
    processToken(state, token);
  }
  if (state.controls.length > 0 || state.definitions.length > 0) {
    throw new TypeError('Console template contains an unclosed control action');
  }
  return state.output;
}
