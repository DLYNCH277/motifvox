export interface ParsedArgs {
  command: string[];
  help: boolean;
  flags: Map<string, string[]>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const command: string[] = [];
  const flags = new Map<string, string[]>();
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const eq = body.indexOf("=");
      let key: string;
      let value: string;
      if (eq >= 0) {
        key = body.slice(0, eq);
        value = body.slice(eq + 1);
      } else {
        key = body;
        const next = argv[index + 1];
        if (next !== undefined && !next.startsWith("--")) {
          value = next;
          index += 1;
        } else {
          value = "true";
        }
      }
      const list = flags.get(key) ?? [];
      list.push(value);
      flags.set(key, list);
      continue;
    }
    command.push(token);
  }
  return { command, flags, help };
}

export function flag(args: ParsedArgs, key: string): string | undefined {
  const values = args.flags.get(key);
  if (!values || values.length === 0) return undefined;
  return values[values.length - 1];
}

export function flagList(args: ParsedArgs, key: string): string[] {
  return args.flags.get(key) ?? [];
}

export function flagBool(args: ParsedArgs, key: string): boolean {
  const value = flag(args, key);
  return value === "true" || value === "1" || value === "";
}
