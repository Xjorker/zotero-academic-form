/** mammoth 未自带类型声明，这里只声明用到的最小接口 */
declare module 'mammoth' {
  export interface MammothMessage {
    type: string
    message: string
  }

  export interface MammothRawTextResult {
    value: string
    messages: MammothMessage[]
  }

  export function extractRawText(input: { arrayBuffer: ArrayBuffer }): Promise<MammothRawTextResult>

  const mammoth: {
    extractRawText: typeof extractRawText
  }

  export default mammoth
}
