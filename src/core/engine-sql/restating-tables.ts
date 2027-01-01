/** #13291: the `input_table` names of the notes that state a fact beside the one it was read from (restated-facts.ts). The fact was not made from them, so a test of what it was made from leaves them out. */
export const RESTATING_PAGES = 'restating_pages';
/** Which windows of a conversation state the fact: `<page id>:<sourceWindowKey>`, beside the page's own `RESTATING_PAGES` row. None when it was read whole. */
export const RESTATING_WINDOWS = 'restating_windows';
