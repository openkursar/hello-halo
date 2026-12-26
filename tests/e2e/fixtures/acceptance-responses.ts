import type { ModelReply } from './acceptance-model'

/** Keep the raw Responses input on request.body for assertions about order and media. */
export function responsesMessages(input: Array<Record<string, any>>) {
  return input.map(item => {
    if (item.type === 'function_call') {
      return { role: 'assistant', tool_calls: [{ id: item.call_id, function: { name: item.name, arguments: item.arguments } }] }
    }
    const tool = item.type === 'function_call_output'
    const content = tool ? item.output : item.content
    return {
      ...(tool ? { role: 'tool', tool_call_id: item.call_id } : { role: item.role }),
      content: Array.isArray(content) ? content.map(part =>
        part.type === 'input_text' || part.type === 'output_text' ? { type: 'text', text: part.text } : part
      ) : content,
    }
  })
}

export function scriptedResponse(id: string, model: string, reply: ModelReply) {
  const base = { id, model, object: 'response', created_at: Math.floor(Date.now() / 1000) }
  const output = [
    ...(reply.text ? [{ id: `msg_${id}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: reply.text, annotations: [] }] }] : []),
    ...(reply.tools ?? []).map(call => ({ id: `fc_${call.id}`, type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.input), status: 'completed' })),
  ]
  const completed = { ...base, status: 'completed', output, usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } }
  return {
    completed,
    stream(write: (type: string, value: unknown) => void) {
      let sequence = 0
      const emit = (type: string, fields: object) => write(type, { type, sequence_number: sequence++, ...fields })
      emit('response.created', { response: { ...base, status: 'in_progress', output: [] } })
      for (const [output_index, item] of output.entries()) {
        const location = { item_id: item.id, output_index }
        if ('content' in item) {
          const part = item.content[0]
          const position = { ...location, content_index: 0 }
          emit('response.output_item.added', { output_index, item: { ...item, status: 'in_progress', content: [] } })
          emit('response.content_part.added', { ...position, part: { ...part, text: '' } })
          emit('response.output_text.delta', { ...position, delta: part.text })
          emit('response.output_text.done', { ...position, text: part.text })
          emit('response.content_part.done', { ...position, part })
        } else {
          emit('response.output_item.added', { output_index, item: { ...item, status: 'in_progress', arguments: '' } })
          emit('response.function_call_arguments.delta', { ...location, delta: item.arguments })
          emit('response.function_call_arguments.done', { ...location, arguments: item.arguments })
        }
        emit('response.output_item.done', { output_index, item })
      }
      return () => emit('response.completed', { response: completed })
    },
  }
}
