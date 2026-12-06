// CodeMirror 6, bundled by test/e2e/run.ts and served as /cm6.js for editors.html.
import { EditorView, basicSetup } from 'codemirror'
import { json } from '@codemirror/lang-json'

const view = new EditorView({
  doc: '{"cm6": "original"}',
  extensions: [basicSetup, json(), EditorView.contentAttributes.of({ 'aria-label': 'CM6 policy' })],
  parent: document.getElementById('cm6')!,
})
;(window as any).editors.cm6 = () => view.state.doc.toString()
