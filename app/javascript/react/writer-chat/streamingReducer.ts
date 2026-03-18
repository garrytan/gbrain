import { StreamingBlock } from './types';

export interface StreamingState {
  isStreaming: boolean;
  blocks: StreamingBlock[];
  doneHtml: string | null;
  error: string | null;
}

export type StreamingAction =
  | { type: 'STREAM_START' }
  | { type: 'CHUNK'; content: string }
  | { type: 'THINKING_START' }
  | { type: 'THINKING_CHUNK'; content: string }
  | { type: 'THINKING_BLOCK_END' }
  | { type: 'ANSWER_START' }
  | { type: 'TOOL_START'; name: string; displayName: string; query?: string }
  | { type: 'TOOL_QUERY'; name: string; query: string }
  | { type: 'TOOL_RESULT'; name: string; summary?: string; durationMs?: number }
  | { type: 'DONE'; html?: string }
  | { type: 'ERROR'; message: string }
  | { type: 'RESET' };

export function streamingReducer(state: StreamingState, action: StreamingAction): StreamingState {
  switch (action.type) {
    case 'STREAM_START':
      return { isStreaming: true, blocks: [], doneHtml: null, error: null };
    case 'THINKING_START':
      return { ...state, blocks: [...state.blocks, { type: 'model_thinking', content: '' }] };
    case 'THINKING_CHUNK': {
      const blocks = [...state.blocks];
      const last = blocks[blocks.length - 1];
      if (last && (last.type === 'model_thinking' || last.type === 'thinking') && 'content' in last) {
        blocks[blocks.length - 1] = { ...last, content: last.content + action.content };
      }
      return { ...state, blocks };
    }
    case 'THINKING_BLOCK_END':
      return state;
    case 'ANSWER_START':
      return { ...state, blocks: [...state.blocks, { type: 'answer', content: '' }] };
    case 'CHUNK': {
      const blocks = [...state.blocks];
      const last = blocks[blocks.length - 1];
      if (last?.type === 'answer') {
        blocks[blocks.length - 1] = { ...last, content: last.content + action.content };
      } else {
        blocks.push({ type: 'answer', content: action.content });
      }
      return { ...state, blocks };
    }
    case 'TOOL_START':
      return {
        ...state,
        blocks: [...state.blocks, {
          type: 'tool',
          tool: { name: action.name, displayName: action.displayName, status: 'running', query: action.query }
        }]
      };
    case 'TOOL_QUERY': {
      const blocks = [...state.blocks];
      const toolBlock = [...blocks].reverse().find(b => b.type === 'tool' && (b as any).tool.name === action.name);
      if (toolBlock && toolBlock.type === 'tool') {
        (toolBlock as any).tool.query = action.query;
      }
      return { ...state, blocks };
    }
    case 'TOOL_RESULT': {
      const blocks = [...state.blocks];
      const toolBlock = [...blocks].reverse().find(b => b.type === 'tool' && (b as any).tool.name === action.name);
      if (toolBlock && toolBlock.type === 'tool') {
        const tool = (toolBlock as any).tool;
        tool.status = 'done';
        tool.summary = action.summary;
        tool.durationMs = action.durationMs;
      }
      return { ...state, blocks };
    }
    case 'DONE':
      return { ...state, isStreaming: false, doneHtml: action.html || null };
    case 'ERROR':
      return { ...state, isStreaming: false, error: action.message };
    case 'RESET':
      return { isStreaming: false, blocks: [], doneHtml: null, error: null };
    default:
      return state;
  }
}
