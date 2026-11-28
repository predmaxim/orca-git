const expect = (ok, message) => { if (!ok) throw Error(message) }
const frame = () => new Promise(r => setTimeout(r, 25))
async function run() {
  const box = document.createElement('div')
  document.body.append(box)
  const note = {path:'a.txt', blob:'b'.repeat(40), rev:'a'.repeat(40), side:'new', start:{line:1,col:0}, end:{line:1,col:1}, quote:'x', createdAt:1, messages:[{id:'m',author:'user',body:'why?',at:1}]}
  const file = {path:'a.txt', status:'A', to:note.rev, from:'c'.repeat(40), newBlob:note.blob}
  const calls = []
  window.orca = {locale:'en', host:{has:()=>false}, plugin:{request:async(name,input) => {
    calls.push([name,input])
    if (name==='range.diff') return {path:file.path,hunks:[{oldStart:0,newStart:1,section:'',text:'+x'}]}
    if (name==='notes.review') return {notes:[{...note,id:'current',reviewPath:file.path},{...note,id:'old',outdated:true}],legacy:[{...note,id:'legacy'}]}
    if (name==='drafts.place' || name==='drafts.paths') return []
    if (name==='notes.agent') return {agent:'test-agent'}
    if (name==='notes.send') return {ok:true,review:'review-id',to:'same'}
    if (name==='notes.include') return {ok:true, note:{...note,id:'legacy',branch:'topic'}}
    if (name==='skills.list') return {skills:[]}
    throw Error(name)
  }}}
  const { mountDiff } = await import('../src/ui/diff.ts')
  const options = {root:'/repo',files:[file],index:0,mode:'unified',wholeFile:false,onPrefs(){},onIndex(){},onNoteAgent(){},onEditorClosed(){},onScroll(){}}
  const normal = mountDiff(box, options)
  await frame()
  expect(!box.querySelector('.review-btn') && !calls.some(([name])=>name.startsWith('notes.')), 'regular diff mounted the review toolbar or requested notes')
  normal.dispose()
  const view = mountDiff(box, {...options, review:true, branch:'topic', head:file.to})
  await frame()
  expect(box.querySelectorAll('.d-note').length===1 && box.querySelector('.d-note')?.dataset.id==='current','only current thread appears in code')
  expect(box.querySelector('.primary .review-count')?.textContent==='1','default send counts current unsent threads only')
  box.querySelector('.primary.review-btn').click()
  await frame()
  document.querySelector('[role=menuitem]').click()
  await frame()
  const sent = () => calls.filter(([name]) => name==='notes.send').map(([,input])=>input)
  expect(JSON.stringify(sent()[0]?.ids)==='["current"]' && !sent()[0]?.outdated,'default send leaked another discussion')
  box.querySelector('.review-btn').click()
  await frame()
  const groups=[...document.querySelectorAll('.notes-list details')]
  expect(groups.some(g=>g.querySelector('summary')?.textContent.includes('Outdated') && !g.open),'collapsed outdated group missing')
  expect(groups.some(g=>g.querySelector('summary')?.textContent.includes('Unassigned')),'worktree group missing')
  const outdated = groups.find(g=>g.querySelector('summary')?.textContent.includes('Outdated'))
  outdated.open=true
  const send = [...outdated.querySelectorAll('button')].find(b=>b.textContent.includes('Send this outdated'))
  send.click()
  await frame()
  document.querySelector('[role=menuitem]').click()
  await frame()
  expect(JSON.stringify(sent()[1]?.ids)==='["old"]' && sent()[1]?.outdated===true,'explicit send lost the outdated flag')
  box.querySelector('.review-btn').click()
  await frame()
  const unassigned = [...document.querySelectorAll('.notes-list details')].find(d=>d.querySelector('summary')?.textContent.includes('Unassigned'))
  unassigned.open=true
  ;[...unassigned.querySelectorAll('button')].find(b=>b.textContent.includes('Include')).click()
  await frame()
  expect(calls.some(([name, input])=>name==='notes.include' && input.id==='legacy' && input.branch==='topic'),'unassigned discussion adoption missing')
  view.dispose()
  const empty=mountDiff(box,{...options,review:true,branch:'topic',head:file.to,files:[],reason:'file gone',list:true})
  await frame()
  expect(box.textContent.includes('file gone') && document.querySelector('.notes-list'),'empty review must open the discussions list')
  let layoutError
  addEventListener('error', (event) => { layoutError = event.message })
  for (const b of box.querySelectorAll('.seg button')) b.click()
  expect(!layoutError, 'layout hotkeys and buttons must work on empty reviews: '+layoutError)
  empty.dispose()
}
run().then(()=>fetch('/result',{method:'POST',body:'ok'}),error=>fetch('/result',{method:'POST',body:String(error.stack)}))
