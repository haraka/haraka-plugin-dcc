import * as dcc from 'haraka-plugin-dcc'

const response: Promise<string> = dcc.query_dccifd({}, ' spam')

const hooks: Array<(...args: any[]) => unknown> = [
  dcc.register,
  dcc.dcc_data_post,
  dcc.parse_dcc,
  dcc.handle_dcc,
]

// @ts-expect-error training is a string
dcc.query_dccifd({}, true)

export { response, hooks }
