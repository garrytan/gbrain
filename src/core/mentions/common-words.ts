/**
 * Unified English common-word, stopword, generic-noun, and punctuation-noise
 * gate for single-word plain-text auto-mentions (GST-5451).
 *
 * Shared by:
 *   - `src/core/by-mention.ts` (`buildGazetteer`) — suppresses single-word
 *     common English words, punctuation-wrapped stopwords (e.g. "this."),
 *     contractions, pure-punctuation, pure-numeric, and <=2-char tokens from
 *     plain-text auto-linking regardless of capitalization (so heading/sentence
 *     starts like "## Status" or "**Source:**" never pollute the links graph),
 *     unless explicitly opted in via `mentions.allow`.
 *   - `src/core/mentions/aliases.ts` (`captureName` / `isCommonAliasWord`) —
 *     unifies the department/calendar/common-word reject list.
 *   - `src/core/repair/prune-noisy-mentions.ts` — inherits exact gate parity
 *     through `buildGazetteer`.
 *
 * Multi-word names (e.g. "Acme Corp", "Open Source Initiative") and distinctive
 * single-word names (e.g. "Kubernetes", "Anthropic") are unaffected.
 */

import { hasCJK } from '../cjk.ts';

/**
 * Calendar, department and structural words that `aliases.ts` `captureName`
 * drops before `aliasRejection` (distinct from `GENERIC_ENTITY_TOKENS` like
 * `staff` or `will` which flow to `aliasRejection` so explain reports `generic_token`).
 */
export const COMMON_ALIAS_CAPTURE_WORDS: ReadonlySet<string> = new Set([
  'the', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
  'september', 'october', 'november', 'december', 'board', 'finance', 'legal',
  'sales', 'marketing', 'engineering', 'operations', 'support', 'hr', 'it',
  'plan', 'report', 'team', 'project', 'update', 'review', 'company',
]);

/**
 * Curated lowercase single-word English stopwords, function words, common
 * verbs/adverbs/adjectives, calendar/time terms, and generic structural or
 * relationship nouns that produce massive false-positive auto-mention edges
 * when a brain contains a page with that single-word title.
 *
 * Deliberately excludes ordinary personal given names (e.g. "john", "mark",
 * "ally", "grace", "grant", "hope") and distinctive tech/brand names.
 */
export const COMMON_ENGLISH_WORDS: ReadonlySet<string> = new Set([
  // Articles, pronouns, determiners & quantifiers
  'the', 'and', 'for', 'you', 'she', 'her', 'him', 'his', 'its', 'our', 'who',
  'all', 'any', 'few', 'own', 'one', 'two', 'not', 'but', 'nor', 'yet', 'too',
  'out', 'off', 'now', 'new', 'old', 'big', 'low', 'top', 'end', 'per', 'via',
  'yes', 'hey', 'bye', 'etc',
  'this', 'that', 'these', 'those', 'they', 'them', 'their', 'theirs',
  'themselves', 'myself', 'yourself', 'yourselves', 'himself', 'herself',
  'itself', 'ourselves', 'your', 'yours', 'ours', 'mine', 'hers',
  'what', 'which', 'whom', 'whose', 'whoever', 'whatever', 'whichever',
  'someone', 'somebody', 'something', 'anyone', 'anybody', 'anything',
  'everyone', 'everybody', 'everything', 'nobody', 'nothing', 'none',
  'some', 'many', 'much', 'more', 'most', 'each', 'every', 'both',
  'either', 'neither', 'other', 'others', 'another', 'such', 'same',
  'self', 'ones', 'several', 'certain', 'various',

  // Prepositions, conjunctions & discourse connectors
  'about', 'above', 'across', 'after', 'against', 'along', 'amid', 'among',
  'amongst', 'around', 'because', 'before', 'behind', 'below', 'beneath',
  'beside', 'besides', 'between', 'beyond', 'despite', 'down', 'during',
  'except', 'from', 'inside', 'into', 'near', 'onto', 'outside', 'over',
  'past', 'regarding', 'round', 'since', 'than', 'through', 'throughout',
  'till', 'toward', 'towards', 'under', 'underneath', 'unlike', 'until',
  'unto', 'upon', 'versus', 'with', 'within', 'without', 'although', 'though',
  'unless', 'whether', 'while', 'whilst', 'whereas', 'therefore', 'however',
  'moreover', 'furthermore', 'nevertheless', 'otherwise', 'instead',
  'meanwhile', 'indeed', 'also', 'even', 'still', 'then', 'thus', 'hence',
  'else', 'plus', 'minus',

  // Adverbs & interrogatives (time, place, manner, degree)
  'how', 'why', 'when', 'where', 'whenever', 'wherever', 'here', 'there',
  'everywhere', 'somewhere', 'anywhere', 'nowhere', 'just', 'only', 'very',
  'really', 'quite', 'rather', 'almost', 'already', 'always', 'never',
  'often', 'sometimes', 'usually', 'rarely', 'seldom', 'ever', 'soon',
  'later', 'early', 'earlier', 'late', 'today', 'tomorrow', 'yesterday',
  'tonight', 'daily', 'weekly', 'monthly', 'yearly', 'annually', 'hourly',
  'nightly', 'quarterly', 'recently', 'currently', 'previously', 'formerly',
  'originally', 'initially', 'finally', 'eventually', 'immediately',
  'directly', 'quickly', 'slowly', 'easily', 'simply', 'merely', 'mostly',
  'mainly', 'largely', 'partly', 'nearly', 'barely', 'hardly', 'truly',
  'actually', 'basically', 'generally', 'typically', 'normally', 'especially',
  'particularly', 'specifically', 'exactly', 'probably', 'possibly', 'maybe',
  'perhaps', 'likely', 'unlikely', 'certainly', 'definitely', 'clearly',
  'obviously', 'apparently', 'presumably', 'seemingly', 'together', 'apart',
  'away', 'back', 'forth', 'forward', 'backward', 'ahead', 'aside', 'again',
  'once', 'twice', 'enough', 'well', 'best', 'better', 'worse', 'worst',
  'less', 'least', 'altogether', 'anyway', 'elsewhere', 'further',
  'hereafter', 'hereby', 'herein', 'likewise', 'nonetheless', 'nowadays',
  'overall', 'shortly', 'somewhat', 'thereby', 'therein', 'thereof',

  // Auxiliaries & common verbs (base and frequent inflections)
  'use', 'get', 'set', 'run', 'add', 'put', 'let', 'see', 'say', 'ask', 'try',
  'has', 'had', 'was', 'are', 'did', 'can', 'may',
  'would', 'could', 'should', 'shall', 'must', 'might', 'ought',
  'need', 'needs', 'needed', 'have', 'having', 'been', 'being', 'were',
  'does', 'doing', 'done', 'make', 'makes', 'made', 'making',
  'take', 'takes', 'took', 'taken', 'taking', 'give', 'gives', 'gave',
  'given', 'giving', 'come', 'comes', 'came', 'coming', 'goes', 'went',
  'gone', 'going', 'know', 'knows', 'knew', 'known', 'knowing',
  'think', 'thinks', 'thought', 'thinking', 'want', 'wants', 'wanted',
  'look', 'looks', 'looked', 'looking', 'find', 'finds', 'found', 'finding',
  'tell', 'tells', 'told', 'work', 'works', 'worked', 'working',
  'call', 'calls', 'called', 'calling', 'keep', 'keeps', 'kept', 'keeping',
  'begin', 'begins', 'began', 'begun', 'start', 'starts', 'started', 'starting',
  'stop', 'stops', 'stopped', 'stopping', 'show', 'shows', 'showed', 'shown',
  'showing', 'hear', 'heard', 'play', 'plays', 'played', 'move', 'moves',
  'moved', 'moving', 'live', 'lives', 'lived', 'living', 'believe',
  'hold', 'holds', 'held', 'bring', 'brings', 'brought', 'happen', 'happens',
  'happened', 'write', 'writes', 'wrote', 'written', 'writing',
  'provide', 'provides', 'provided', 'stand', 'stands', 'stood', 'lose', 'lost',
  'meet', 'meets', 'meeting', 'meetings', 'include', 'includes', 'included',
  'including', 'continue', 'continues', 'continued', 'learn', 'learns', 'learned',
  'change', 'changes', 'changed', 'changing', 'lead', 'leads', 'leading',
  'understand', 'watch', 'watched', 'follow', 'follows', 'followed', 'following',
  'create', 'creates', 'created', 'creating', 'speak', 'spoke',
  'read', 'reads', 'reading', 'allow', 'allows', 'allowed', 'spend', 'spent',
  'grow', 'grew', 'grown', 'open', 'opens', 'opened', 'opening',
  'close', 'closes', 'closed', 'closing', 'walk', 'offer', 'offers', 'offered',
  'remember', 'love', 'consider', 'appear', 'appears', 'appeared',
  'wait', 'waiting', 'serve', 'send', 'sends', 'sent', 'sending',
  'expect', 'build', 'builds', 'built', 'building', 'stay', 'fall', 'fell',
  'reach', 'remain', 'remains', 'suggest', 'raise', 'pass', 'passes', 'passed',
  'sell', 'sold', 'require', 'requires', 'required', 'decide', 'decided',
  'return', 'returns', 'returned', 'explain', 'develop', 'carry', 'break',
  'receive', 'received', 'agree', 'agreed', 'support', 'supports', 'supported',
  'check', 'checks', 'checked', 'checking', 'help', 'helps', 'helped', 'helping',
  'turn', 'turns', 'turned', 'leave', 'left', 'feel', 'felt',
  'seem', 'seems', 'seemed', 'become', 'becomes', 'became', 'mean', 'means',
  'meant', 'used', 'using', 'said', 'says', 'saying', 'seen', 'seeing',
  'gets', 'getting', 'gotten', 'puts', 'putting', 'runs', 'running',
  'sets', 'setting', 'adds', 'added', 'adding', 'asked', 'asking',
  'tried', 'trying', 'save', 'saved', 'saving', 'load', 'loaded', 'loading',
  'sync', 'synced', 'syncing', 'push', 'pushed', 'pull', 'pulled',
  'test', 'tests', 'tested', 'testing', 'skip', 'skipped',
  'fail', 'fails', 'failed', 'failing', 'fixed', 'fixes', 'fixing',
  'edit', 'edits', 'edited', 'editing', 'view', 'views', 'viewed',
  'list', 'lists', 'listed', 'listing', 'sort', 'sorted', 'join', 'joined',
  'link', 'links', 'linked', 'linking', 'post', 'posts', 'posted',
  'share', 'shared', 'sharing', 'track', 'tracks', 'tracked', 'tracking',
  'plan', 'plans', 'planned', 'planning', 'review', 'reviews', 'reviewed',
  'reviewing', 'report', 'reports', 'reported', 'reporting',
  'update', 'updates', 'updated', 'updating', 'note', 'notes', 'noted', 'noting',
  'copy', 'copied', 'paste', 'reset', 'clear', 'clean', 'merge', 'merged',
  'split', 'draft', 'drafts', 'ship', 'shipped', 'shipping',
  'launch', 'launched', 'deploy', 'deployed', 'queue', 'queued',
  'fetch', 'fetched', 'parse', 'parsed', 'print', 'printed',
  'delete', 'deleted', 'remove', 'removed', 'insert', 'inserted',
  'select', 'selected', 'filter', 'filtered', 'search', 'searched',
  'query', 'queries', 'match', 'matches', 'matched', 'count', 'counts',
  'counted', 'apply', 'applied', 'verify', 'verified', 'enable', 'enabled',
  'disable', 'disabled',

  // Common adjectives, states, ordinals & number words
  'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth',
  'ninth', 'tenth', 'last', 'next', 'previous', 'prior', 'final', 'initial',
  'zero', 'three', 'four', 'five', 'seven', 'eight', 'nine', 'eleven', 'twelve',
  'twenty', 'thirty', 'forty', 'fifty', 'hundred', 'thousand', 'million', 'billion',
  'good', 'great', 'high', 'higher', 'highest', 'lower', 'lowest',
  'small', 'smaller', 'smallest', 'large', 'larger', 'largest',
  'long', 'longer', 'longest', 'short', 'shorter', 'shortest',
  'little', 'huge', 'tiny', 'fast', 'faster', 'fastest', 'slow', 'slower',
  'quick', 'newer', 'newest', 'older', 'oldest', 'young', 'right', 'wrong',
  'real', 'fake', 'main', 'major', 'minor', 'primary', 'secondary',
  'default', 'custom', 'standard', 'normal', 'regular', 'common', 'general',
  'special', 'specific', 'local', 'remote', 'global', 'public', 'private',
  'internal', 'external', 'shared', 'personal', 'direct', 'indirect',
  'single', 'double', 'triple', 'multiple', 'total', 'whole', 'entire',
  'half', 'part', 'partial', 'extra', 'additional', 'basic', 'simple',
  'easy', 'hard', 'difficult', 'heavy', 'light', 'strong', 'weak',
  'plain', 'pure', 'exact', 'rough', 'broad', 'wide', 'narrow', 'deep',
  'flat', 'free', 'paid', 'cheap', 'expensive', 'rich', 'poor',
  'safe', 'unsafe', 'sure', 'unclear', 'possible', 'impossible',
  'available', 'unavailable', 'current', 'recent', 'modern', 'former',
  'future', 'present', 'similar', 'different', 'equal', 'separate',
  'independent', 'usual', 'typical', 'average', 'spare', 'fresh', 'dirty',
  'bold', 'quiet', 'loud', 'warm', 'cold', 'cool', 'dark', 'bright',
  'white', 'black', 'blue', 'green', 'yellow', 'brown', 'gray', 'grey',
  'pink', 'purple', 'orange', 'silver', 'gold', 'golden',
  'important', 'critical', 'urgent', 'serious', 'useful', 'helpful', 'relevant',
  'core', 'base', 'root', 'auto', 'manual', 'static', 'dynamic', 'async',
  'live', 'dead', 'busy', 'idle', 'fine', 'okay', 'nice', 'kind',
  'happy', 'sorry', 'glad', 'afraid', 'alone', 'alive',
  'active', 'inactive', 'pending', 'ready', 'complete', 'completed', 'finished',
  'paused', 'blocked', 'archived', 'retired', 'expired', 'stale',
  'valid', 'invalid', 'missing', 'empty', 'full', 'true', 'false',
  'human', 'social', 'national', 'international', 'political', 'economic',
  'financial', 'medical', 'legal', 'technical', 'digital', 'online', 'offline',
  'mobile', 'desktop', 'cloud', 'native', 'hybrid', 'smart', 'super', 'ultra',
  'mega', 'mini', 'micro', 'macro', 'multi', 'semi', 'anti',

  // Calendar, time & schedule nouns (superset of aliases.ts COMMON_WORDS)
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'june', 'july', 'august',
  'september', 'october', 'november', 'december', 'spring', 'winter',
  'time', 'times', 'date', 'dates', 'year', 'years', 'month', 'months',
  'week', 'weeks', 'days', 'hour', 'hours', 'minute', 'minutes', 'seconds',
  'moment', 'period', 'quarter', 'quarters', 'season', 'morning', 'afternoon',
  'evening', 'night', 'midnight', 'noon', 'weekend', 'schedule', 'calendar',
  'deadline', 'timeline', 'history', 'duration', 'interval', 'timestamp',

  // Generic structural, document, department & workflow nouns
  'status', 'source', 'sources', 'type', 'types', 'batch', 'batches',
  'onboarding', 'offboarding', 'summary', 'summaries', 'agenda', 'readme',
  'inbox', 'outbox', 'misc', 'info', 'information', 'detail', 'details',
  'overview', 'intro', 'introduction', 'background', 'context', 'content',
  'contents', 'body', 'text', 'title', 'name', 'names', 'label', 'labels',
  'tags', 'category', 'categories', 'class', 'group', 'groups', 'item', 'items',
  'entry', 'entries', 'record', 'records', 'field', 'fields', 'value', 'values',
  'data', 'file', 'files', 'folder', 'folders', 'path', 'paths', 'page', 'pages',
  'docs', 'document', 'documents', 'sheet', 'sheets', 'slide', 'slides',
  'deck', 'decks', 'form', 'forms', 'table', 'tables', 'rows', 'column',
  'columns', 'index', 'chart', 'graph', 'node', 'nodes', 'edge', 'edges',
  'tree', 'branch', 'commit', 'code', 'script', 'tool', 'tools', 'config',
  'setting', 'settings', 'option', 'options', 'param', 'params', 'flag', 'flags',
  'mode', 'state', 'level', 'tier', 'stage', 'phase', 'step', 'steps',
  'task', 'tasks', 'issue', 'issues', 'ticket', 'tickets', 'bugs',
  'error', 'errors', 'warning', 'warnings', 'alert', 'alerts',
  'event', 'events', 'action', 'actions', 'result', 'results', 'output', 'input',
  'request', 'requests', 'response', 'responses', 'message', 'messages',
  'email', 'emails', 'mail', 'chat', 'chats', 'thread', 'threads',
  'comment', 'comments', 'reply', 'replies', 'feedback', 'question', 'questions',
  'answer', 'answers', 'problem', 'problems', 'solution', 'solutions',
  'idea', 'ideas', 'proposal', 'proposals', 'decision', 'decisions',
  'policy', 'policies', 'rule', 'rules', 'guide', 'guides', 'handbook',
  'playbook', 'runbook', 'checklist', 'template', 'templates',
  'example', 'examples', 'sample', 'samples', 'demo', 'demos', 'spec', 'specs',
  'design', 'architecture', 'system', 'systems', 'service', 'services',
  'server', 'client', 'clients', 'platform', 'product', 'products',
  'feature', 'features', 'release', 'releases', 'version', 'versions',
  'suite', 'bench', 'metric', 'metrics', 'score', 'scores', 'rate', 'rates',
  'ratio', 'limit', 'limits', 'quota', 'budget', 'cost', 'costs',
  'price', 'prices', 'revenue', 'profit', 'margin', 'growth', 'scale',
  'volume', 'size', 'number', 'numbers', 'amount', 'percent', 'percentage',
  'median', 'range', 'scope', 'goal', 'goals', 'objective', 'objectives',
  'milestone', 'milestones', 'roadmap', 'strategy', 'vision', 'mission',
  'priority', 'priorities', 'risk', 'risks', 'impact', 'effort', 'quality',
  'health', 'safety', 'security', 'privacy', 'access', 'trust', 'truth',
  'fact', 'facts', 'claim', 'claims', 'proof', 'evidence', 'signal', 'signals',
  'reason', 'reasons', 'cause', 'effect', 'outcome', 'outcomes',
  'process', 'workflow', 'pipeline', 'cycle', 'loop', 'session', 'sessions',
  'window', 'slot', 'stack', 'pool', 'cache', 'store', 'storage', 'memory',
  'brain', 'model', 'models', 'agent', 'agents', 'prompt', 'prompts',
  'token', 'tokens', 'chunk', 'chunks', 'rank', 'ranking', 'order', 'format',
  'schema', 'layout', 'style', 'theme', 'color', 'image', 'images',
  'photo', 'photos', 'video', 'videos', 'audio', 'voice', 'sound', 'media',
  'reference', 'references', 'citation', 'quote', 'quotes', 'excerpt', 'snippet',
  'block', 'section', 'header', 'footer', 'sidebar', 'menu', 'button',
  'screen', 'panel', 'card', 'cards', 'board', 'boards', 'dashboard',
  'feed', 'stream', 'channel', 'channels', 'network', 'internet',
  'website', 'site', 'domain', 'host', 'port', 'route', 'endpoint',
  'account', 'accounts', 'profile', 'profiles', 'member', 'members',
  'user', 'users', 'owner', 'owners', 'admin', 'admins', 'guest', 'guests',
  'contact', 'contacts', 'partner', 'partners', 'vendor', 'vendors',
  'customer', 'customers', 'buyer', 'seller', 'investor', 'investors',
  'founder', 'founders', 'leader', 'leaders', 'manager', 'managers',
  'director', 'chief', 'head', 'staff', 'team', 'teams', 'crew', 'squad',
  'committee', 'council', 'company', 'companies', 'firm', 'firms',
  'organization', 'organizations', 'business', 'enterprise', 'startup', 'startups',
  'venture', 'fund', 'funds', 'brand', 'brands', 'market', 'markets',
  'industry', 'sector', 'region', 'regions', 'country', 'countries', 'states',
  'city', 'cities', 'town', 'place', 'places', 'area', 'areas', 'zone',
  'room', 'rooms', 'office', 'offices', 'home', 'house', 'building',
  'street', 'road', 'address', 'location', 'locations', 'world', 'earth',
  'space', 'point', 'points', 'line', 'lines', 'side', 'sides', 'center',
  'middle', 'front', 'bottom', 'corner', 'surface', 'layer', 'frame',
  'case', 'cases', 'thing', 'things', 'stuff', 'kinds', 'shape',
  'piece', 'pieces', 'unit', 'units', 'object', 'subject', 'topic', 'topics',
  'matter', 'sense', 'opinion', 'thoughts', 'mind', 'heart', 'hand', 'hands',
  'face', 'eyes', 'word', 'words', 'term', 'terms', 'phrase', 'story', 'stories',
  'news', 'press', 'blog', 'article', 'articles', 'paper', 'papers',
  'book', 'books', 'chapter', 'letter', 'letters', 'memo', 'brief', 'pitch',
  'deal', 'deals', 'contract', 'agreement', 'invoice', 'payment', 'billing',
  'expense', 'equity', 'stock', 'shares', 'seed', 'series', 'fundraising',
  'hiring', 'recruiting', 'interview', 'interviews', 'candidate', 'candidates',
  'intern', 'employee', 'employees', 'role', 'roles', 'salary', 'bonus', 'perk',
  'culture', 'finance', 'sales', 'marketing', 'engineering', 'operations',
  'research', 'science', 'analytics', 'comms', 'compliance', 'audit',
  'training', 'coaching', 'learning', 'study', 'course', 'school', 'college',
  'university', 'program', 'project', 'projects', 'initiative', 'campaign',
  'conference', 'summit', 'workshop', 'webinar', 'podcast', 'newsletter',
  'community', 'forum', 'club', 'guild', 'cohort', 'alumni', 'hr', 'it',

  // People, family, relationship & greeting nouns
  'person', 'people', 'humans', 'individual', 'adult', 'child', 'children',
  'kids', 'baby', 'family', 'families', 'parent', 'parents', 'father', 'mother',
  'brother', 'brothers', 'sister', 'sisters', 'sibling', 'siblings',
  'spouse', 'husband', 'wife', 'daughter', 'daughters', 'uncle', 'aunt',
  'cousin', 'grandma', 'grandpa', 'grandmother', 'grandfather',
  'friend', 'friends', 'colleague', 'colleagues', 'peer', 'peers', 'neighbor',
  'mentor', 'mentors', 'advisor', 'advisors', 'coach', 'teacher', 'student',
  'doctor', 'lawyer', 'author', 'writer', 'editor', 'speaker', 'reader',
  'viewer', 'player', 'driver', 'worker', 'maker', 'builder', 'creator',
  'artist', 'singer', 'actor', 'woman', 'women', 'girl', 'girls', 'boys',
  'guys', 'folks', 'crowd', 'welcome', 'hello', 'thanks', 'thank', 'please',
  'cheers', 'regards', 'greetings', 'goodbye',
]);

/** Common single-word English contractions (apostrophe normalized to ASCII '). */
export const COMMON_CONTRACTIONS: ReadonlySet<string> = new Set([
  "i'm", "i've", "i'll", "i'd", "you're", "you've", "you'll", "you'd",
  "he's", "she's", "it's", "we're", "we've", "we'll", "we'd",
  "they're", "they've", "they'll", "they'd", "that's", "there's", "here's",
  "what's", "who's", "where's", "when's", "let's",
  "isn't", "aren't", "wasn't", "weren't", "hasn't", "haven't", "hadn't",
  "doesn't", "don't", "didn't", "won't", "wouldn't", "can't", "couldn't",
  "shouldn't", "mustn't", "ain't",
]);

const EDGE_PUNCT_RE = /^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu;
const QUARTER_RE = /^(?:q[1-4]|h[12]|fy\d{2,4})$/i;
const PURE_NUMERIC_RE = /^\d+$/;

/** Normalize a single-word mention candidate: NFC, strip outer punctuation/symbols/whitespace, lowercase. */
export function normalizeMentionSingleWord(raw: string): string {
  return raw.normalize('NFC').replace(EDGE_PUNCT_RE, '').replace(/[\u2018\u2019]/g, "'").toLowerCase();
}

export function isQuarterToken(token: string): boolean {
  return QUARTER_RE.test(token);
}

export function isPureNumericToken(token: string): boolean {
  return PURE_NUMERIC_RE.test(token);
}

/** True when a single word is a common English word, quarter/fiscal code, or pure number. */
export function isCommonEnglishWord(token: string): boolean {
  const norm = normalizeMentionSingleWord(token);
  if (!norm) return true;
  return COMMON_ENGLISH_WORDS.has(norm) || COMMON_CONTRACTIONS.has(norm) || isQuarterToken(norm) || isPureNumericToken(norm);
}

/**
 * True when a primary title or alias should be rejected as noisy single-word
 * English/punctuation/numeric text for plain-text auto-mentions.
 *
 * Multi-word names (e.g. "Acme Corp", "Open Source Initiative") always return
 * false unless the raw title is a single whitespace-free English contraction
 * (e.g. "don't", which splits into ["don", "t"] under the word tokenizer).
 */
export function isNoisySingleWordName(rawName: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const trimmed = rawName.trim();
  if (!/\s/.test(trimmed)) {
    const norm = normalizeMentionSingleWord(trimmed);
    if (!norm) return true;
    if (COMMON_CONTRACTIONS.has(norm)) return true;
    if (tokens.length === 1 && !hasCJK(norm) && norm.length <= 2) return true;
    if (tokens.length === 1 && isCommonEnglishWord(norm)) return true;
  }
  if (tokens.length === 1) {
    const tok = tokens[0]!;
    if (!hasCJK(tok) && tok.length <= 2) return true;
    return isCommonEnglishWord(tok);
  }
  return false;
}
