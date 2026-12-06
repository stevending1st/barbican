/** 从模型回复里抠 JSON：容忍 ``` 围栏与前后废话，取第一个 `{` 到最后一个 `}`。
 *
 *  模型返回的永远是不可信文本，"请只输出 JSON" 是请求不是保证。
 *  解析失败必须由调用方当成「这次没拿到结果」处理（降级/重试），不能当成空对象继续走——
 *  那会让「模型没答」变成「模型答了但内容为空」，两者在留痕上完全不同。
 */
export function extractJsonObject(text: string): unknown {
  const fenced = text.match(/```(?:\w+\n)?([\s\S]*?)```/);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}
