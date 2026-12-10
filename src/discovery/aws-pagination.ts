export type AwsPageIterationOptions = Readonly<{
  continueWhile: (token: string | undefined) => boolean;
  signal?: AbortSignal;
  repeatedTokenError: (token: string) => Error;
}>;

export async function* iterateAwsPages<Page>(
  requestPage: (token: string | undefined) => Promise<Page>,
  nextToken: (page: Page) => string | undefined,
  options: AwsPageIterationOptions,
): AsyncGenerator<Page> {
  let token: string | undefined;
  const seenTokens = new Set<string>();
  do {
    const page = await requestPage(token);
    yield page;
    token = nextToken(page);
    if (token !== undefined) {
      if (seenTokens.has(token)) {throw options.repeatedTokenError(token);}
      seenTokens.add(token);
    }
  } while (options.continueWhile(token) && !options.signal?.aborted);
}
