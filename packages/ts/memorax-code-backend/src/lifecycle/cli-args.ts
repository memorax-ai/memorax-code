// The first split option takes precedence over every inline occurrence.
export function argValue(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index >= 0) return argv[index + 1];
  return argv.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
}

export function homeArgValue(argv: readonly string[]): string | undefined {
  for (const [index, arg] of argv.entries()) {
    if (arg !== "--home" && !arg.startsWith("--home=")) continue;
    const split = arg === "--home";
    const value = split ? argv[index + 1] : arg.slice("--home=".length);
    if (!value?.trim() || (split && value.startsWith("--"))) {
      throw new Error("memorax-code: --home requires a directory");
    }
  }
  return argValue(argv, "--home");
}

export function hasOption(argv: readonly string[], name: string): boolean {
  return argv.some((arg) => arg === name || arg.startsWith(`${name}=`));
}

export function hasFlag(argv: readonly string[], name: string): boolean {
  return argv.includes(name);
}
