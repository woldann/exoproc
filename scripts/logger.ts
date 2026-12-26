const useColor = () =>
  !process.env.NO_COLOR &&
  (typeof Bun !== 'undefined'
    ? Bun.enableANSIColors
    : Boolean(process.stdout.isTTY));

const style = (codes: string, text: string) =>
  useColor() ? `\x1b[${codes}m${text}\x1b[0m` : text;

/**
 * Zero-dependency ASCII logger for build scripts.
 */
export const log = {
  info: (msg: string) => console.log(`${style('46;30', ' INFO ')} ${msg}`),
  wait: (msg: string) => console.log(`${style('44;30', ' WAIT ')} ${msg}`),
  done: (msg: string) => console.log(`${style('42;30', ' DONE ')} ${msg}`),
  warn: (msg: string) => console.log(`${style('43;30', ' WARN ')} ${msg}`),
  fail: (msg: string) =>
    console.error(`${style('41;30', ' FAIL ')} ${style('31', msg)}`),
  bold: (msg: string) => style('1', msg),
  dim: (msg: string) => style('2', msg),
  line: (msg: string = '') => console.log(msg),
  section: (title: string) => {
    console.log(`\n${style('1;36', title)}`);
    console.log(style('36', ''.padStart(title.length, '─')));
  },
};
