const ESC = '\u001b';
const ST = `${ESC}\\`;
const APPEARANCE_REPORTS_ON = `${ESC}[?2031h`;
const APPEARANCE_REPORTS_OFF = `${ESC}[?2031l`;
const APPEARANCE_REPORTS_QUERY = `${ESC}[?2031$p`;
const APPEARANCE_QUERIES = [`${ESC}[?996n`, `${ESC}[?997n`];
// Fish asks this at startup and waits ten seconds for an answer, which no
// attached terminal may be there to give.
const DEVICE_QUERIES = [`${ESC}[c`, `${ESC}[0c`];
const VT100_REPLY = `${ESC}[?1;2c`;
const FOREGROUND_QUERIES = [`${ESC}]10;?\u0007`, `${ESC}]10;?${ST}`];
const BACKGROUND_QUERIES = [`${ESC}]11;?\u0007`, `${ESC}]11;?${ST}`];
const SEQUENCES = [
  APPEARANCE_REPORTS_ON, APPEARANCE_REPORTS_OFF, APPEARANCE_REPORTS_QUERY,
  ...APPEARANCE_QUERIES, ...DEVICE_QUERIES, ...FOREGROUND_QUERIES, ...BACKGROUND_QUERIES,
];

const parseColor = (value) => {
  if (typeof value !== 'string') return null;
  const hex = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)?.[1];
  if (hex) {
    const expanded = hex.length === 3 ? [...hex].map((part) => part + part).join('') : hex;
    return [0, 2, 4].map((offset) => Number.parseInt(expanded.slice(offset, offset + 2), 16));
  }
  const rgb = value.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  return rgb ? rgb.slice(1, 4).map((part) => Math.min(255, Number(part))) : null;
};

const colorReport = (code, color) => {
  const channels = parseColor(color)?.map((channel) => channel.toString(16).padStart(2, '0').repeat(2));
  return channels ? `${ESC}]${code};rgb:${channels.join('/')}${ST}` : null;
};

export const terminalThemeModeReport = (themeMode) => `${ESC}[?997;${themeMode === 'light' ? 2 : 1}n`;

/**
 * Answers what a program asks about the terminal's look, so it need not wait
 * for a browser to. `pending` is the cut-off question the last chunk ended in.
 */
export const consumeTerminalThemeQueries = (pending, data, { themeMode, foreground, background, modeEnabled }) => {
  if (!pending && !data.includes(ESC)) return { pending: '', responses: [], modeEnabled };
  const input = `${pending}${data}`;
  const responses = [];

  for (let index = input.indexOf(ESC); index !== -1; index = input.indexOf(ESC, index + 1)) {
    const sequence = SEQUENCES.find((candidate) => input.startsWith(candidate, index));
    if (sequence === APPEARANCE_REPORTS_ON) modeEnabled = true;
    else if (sequence === APPEARANCE_REPORTS_OFF) modeEnabled = false;
    else if (sequence === APPEARANCE_REPORTS_QUERY) responses.push(`${ESC}[?2031;${modeEnabled ? 1 : 2}$y`);
    else if (APPEARANCE_QUERIES.includes(sequence)) responses.push(terminalThemeModeReport(themeMode));
    else if (DEVICE_QUERIES.includes(sequence)) responses.push(VT100_REPLY);
    else if (FOREGROUND_QUERIES.includes(sequence)) responses.push(colorReport(10, foreground));
    else if (BACKGROUND_QUERIES.includes(sequence)) responses.push(colorReport(11, background));
  }

  // A question ends in at most one ESC of its own (inside ST), so the start of
  // a cut-off one is one of the last two.
  const last = input.lastIndexOf(ESC);
  const starts = last === -1 ? [] : [input.lastIndexOf(ESC, last - 1), last];
  const cutOff = starts
    .filter((start) => start !== -1)
    .map((start) => input.slice(start))
    .find((suffix) => SEQUENCES.some((sequence) => sequence.length > suffix.length && sequence.startsWith(suffix)));
  return { pending: cutOff ?? '', responses: responses.filter(Boolean), modeEnabled };
};
