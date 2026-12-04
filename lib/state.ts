let applying = false;

export const runtimeFlags = {
  get applying(): boolean {
    return applying;
  },
  set applying(v: boolean) {
    applying = v;
  },
};