import { compareScreens } from '../test/replicationScenarios.js'

const result = await compareScreens()
console.log(JSON.stringify(result, null, 2))
if (Object.keys(result.failures).length > 0) process.exitCode = 1
