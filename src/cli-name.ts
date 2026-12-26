const invokedName = process.argv[1]?.split(/[\\/]/).pop();
export const cliName = invokedName === 'prometheus-ts' || invokedName === 'prometheus-typescript'
  ? invokedName
  : 'prometheus';
