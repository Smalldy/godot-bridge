export default {
  boolean: () => ({ default: value => value }),
  string: () => ({ default: (value) => ({ volatile: () => value }) }),
  object: (shape) => shape,
}
