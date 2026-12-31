import { createRoot } from 'react-dom/client'
import { HakariClassroom, type HakariClassroomProps } from './classroom'

/** Education mode for pages without React:
 *  `const stop = HakariClassroom.mount(element, { src, room: { url, getToken } })` */
export function mount(el: Element, props: HakariClassroomProps): () => void {
  const root = createRoot(el)
  root.render(<HakariClassroom {...props} />)
  return () => root.unmount()
}
