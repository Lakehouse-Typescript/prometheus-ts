function isMissingPackage(error: unknown, packageName: string): boolean {
  if (!(error instanceof Error)) {return false;}
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ERR_MODULE_NOT_FOUND'
    && (error.message.includes(`Cannot find package '${packageName}'`)
      || error.message.includes(`Cannot find module '${packageName}'`));
}

export async function loadProviderPackage<T>(packageName: string, providerName: string): Promise<T> {
  try {
    return await import(/* @vite-ignore */ packageName) as T;
  } catch (error) {
    if (!isMissingPackage(error, packageName)) {throw error;}
    throw new Error(
      `${providerName} discovery requires the optional ${packageName} package. Install it with npm install ${packageName}.`,
      { cause: error },
    );
  }
}
