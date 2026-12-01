// Recognize malformed dash counts for redaction before yargs handles syntax.
export const TASK_PARAMS_FLAG = /^(-+)(?:no-)?params(\.|=|$)/i

export const TASK_PARAMS_USAGE = "Invalid arguments with --params. Pass a complete JSON object as one quoted argument and check the other options."

export const TASK_PARAM_FLAG = /^(-+)(?:no-)?param(\.|=|$)/i

export const TASK_PARAM_USAGE = "Invalid arguments with --param. Pass each parameter as key=value and check the other options."

export const TASK_PARAM_TYPE_FLAG = /^(-+)(?:no-)?param-type(\.|=|$)/i

export const TASK_PARAM_TYPE_USAGE = "Invalid arguments with --param-type. Pass each parameter type as key=manual|system|auto and check the other options."
