const expect = (ok, message) => { if (!ok) throw Error(message) }
const frame = () => new Promise(r => setTimeout(r, 25))
async function run() {
  const box = document.createElement('div')
  document.body.append(box)
  const note = {path:'a.txt', blob:'b'.repeat(40), rev:'a'.repeat(40), side:'new', start:{line:1,col:0}, end:{line:1,col:1}, quote:'x', createdAt:1, messages:[{id:'m',author:'user',body:'why?',at:1}]}
  const file = {path:'a.txt', status:'A', to:note.rev, from:'c'.repeat(40), newBlob:note.blob}
  const from = 'f'.repeat(40), to = 'e'.repeat(40)
  const viewFile = {path:'b.txt', status:'M', from, to, oldBlob:'1'.repeat(40), newBlob:'2'.repeat(40)}
  const at = (line) => ({start:{line,col:0}, end:{line,col:1}})
  // In a view: one note its commit rewrote, one outdated in the branch and never sent, one the view does not show.
  const viewNotes = [
    {...note, id:'here', path:'b.txt', blob:viewFile.newBlob, reviewPath:'b.txt', changedHere:true, ...at(3)},
    {...note, id:'late', path:'b.txt', blob:viewFile.newBlob, reviewPath:'b.txt', outdated:true, changedBy:'b'.repeat(40), ...at(5)},
    {...note, id:'elsewhere', path:'c.txt'}
  ]
  const calls = []
  window.orca = {locale:'en', host:{has:()=>false}, plugin:{request:async(name,input) => {
    calls.push([name,input])
    if (name==='range.diff' && input.path==='b.txt') return {path:'b.txt',hunks:[{oldStart:1,newStart:1,section:'',text:' a\n b\n-c\n+C\n d\n e'}]}
    // The WebStorm look: a hunk below line 1 (a fold above it) with a line longer than its half.
    if (name==='range.diff' && input.path==='w.txt') return {path:'w.txt',hunks:[{oldStart:10,newStart:10,section:'fn',text:' keep\n-old line\n+new line '+'x'.repeat(400)+'\n keep too'}]}
    if (name==='range.diff' && input.path==='z.txt') return {path:'z.txt',hunks:[{oldStart:1,newStart:1,section:'',text:Array.from({length:600},(_,i) => (i===5?'+':' ')+'line '+i).join('\n')}]}
    if (name==='range.diff') return {path:file.path,hunks:[{oldStart:0,newStart:1,section:'',text:'+x'}]}
    if (name==='notes.review' && input.view) return {notes:viewNotes,legacy:[]}
    // notes.open shows the outdated note in its original context: no labels of a view there.
    // A whole-branch tab on a HEAD the branch has grown past: the worker refuses it until it builds the tab anew.
    if ((name==='notes.review' || name==='drafts.place') && input.root==='/stale') throw Error('The review changed. Refresh it to see the current changes.')
    if (name==='notes.review' && input.root==='/broken') throw Error('disk full')
    if (name==='review.diffRefresh') return {ok:true}
    if (name==='notes.review' && input.root==='/hist') return {notes:[{...note,id:'src',outdated:true,changedBy:'b'.repeat(40)}],legacy:[]}
    // The outdated thread went out once: Send all leaves it to its own button.
    if (name==='notes.review') return {notes:[{...note,id:'current',reviewPath:file.path},{...note,id:'old',outdated:true,messages:[{id:'s',author:'user',body:'first',at:0,sentAt:1},...note.messages]}],legacy:[{...note,id:'legacy'}]}
    if (name==='drafts.place') return input.anchors.map(() => ({}))
    if (name==='drafts.paths') return []
    if (name==='notes.add') return {ok:true, note:{...note,...input.draft,id:'added',messages:[{id:'n',author:'user',body:input.draft.body,at:2}]}}
    if (name==='review.whole') return {ok:true}
    if (name==='notes.agent') return {agent:'test-agent'}
    if (name==='notes.send') return {ok:true,review:'review-id',to:'same'}
    if (name==='notes.include') return {ok:true, note:{...note,id:'legacy',branch:'topic'}}
    if (name==='skills.list') return {skills:['tools/orders-review/SKILL.md']}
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
  expect(groups.some(g=>g.querySelector('summary')?.textContent.includes('Outdated') && g.open),'the outdated group is missing or folded')
  expect(groups.some(g=>g.querySelector('summary')?.textContent.includes('Unassigned') && !g.open),'the unassigned group is missing or unfolded')
  const outdated = groups.find(g=>g.querySelector('summary')?.textContent.includes('Outdated'))
  expect(outdated.querySelector('.notes-thread')?.textContent.includes('first') && outdated.querySelector('.notes-thread').textContent.includes('why?'),'an outdated thread shows its messages at once')
  expect(!document.querySelector('.notes-list .notes-skills') && !document.querySelector('.notes-list .notes-empty'),'the list holds neither the skills nor the empty note')
  const send = [...outdated.querySelectorAll('button')].find(b=>b.textContent.includes('Send this outdated'))
  send.click()
  await frame()
  document.querySelector('[role=menuitem]').click()
  await frame()
  expect(JSON.stringify(sent()[1]?.ids)==='["old"]' && sent()[1]?.outdated===true,'explicit send lost the outdated flag')
  box.querySelector('.review-btn').click()
  await frame()
  const unassigned = [...document.querySelectorAll('.notes-list details')].find(d=>d.querySelector('summary')?.textContent.includes('Unassigned'))
  unassigned.querySelector('summary').click()
  expect(unassigned.open, 'a click unfolds the unassigned group')
  ;[...unassigned.querySelectorAll('button')].find(b=>b.textContent.includes('Include')).click()
  await frame()
  expect(calls.some(([name, input])=>name==='notes.include' && input.id==='legacy' && input.branch==='topic'),'unassigned discussion adoption missing')
  // A group the user folds stays folded when the list is drawn again.
  const folded = document.querySelector('.notes-list details')
  folded.open = false
  await frame()
  expect(!document.querySelector('.notes-list details').open, 'the fold holds')
  document.querySelector('.layer')?.click()
  await frame()
  box.querySelector('.review-btn[aria-label="Review skills"]').click()
  await frame()
  expect(document.querySelector('.popover .notes-skills')?.textContent.includes('Add a skill'), 'the skills open from a button of their own')
  expect(document.querySelector('.notes-skill b')?.textContent === 'orders-review', 'a skill is called by its name')
  view.dispose()
  const empty=mountDiff(box,{...options,review:true,branch:'topic',head:file.to,files:[],reason:'file gone',list:true})
  await frame()
  expect(box.textContent.includes('file gone') && document.querySelector('.notes-list'),'empty review must open the discussions list')
  let layoutError
  addEventListener('error', (event) => { layoutError = event.message })
  for (const b of box.querySelectorAll('.seg button')) b.click()
  expect(!layoutError, 'layout hotkeys and buttons must work on empty reviews: '+layoutError)
  empty.dispose()

  // A commit view: its caption, the notes where the view places them, threads it does not show, and never-sent outdated ones in Send all.
  localStorage.setItem('git-log.drafts./view', JSON.stringify([{key:'d1', branch:'topic', version:to, anchor:{...note, path:'other.txt'}, text:'kept', start:'', images:[]}]))
  calls.length = 0
  const commit = mountDiff(box, {...options, root:'/view', mode:'split', review:true, branch:'topic', head:to, files:[viewFile], view:{from, to, hashes:[to], subject:'Fix parser', count:1}})
  await frame()
  await frame()
  const input = (name) => calls.filter(([n]) => n===name).map(([,i]) => i)
  const viewOnly = JSON.stringify({from, to})
  expect(box.querySelector('.diff-header').textContent.includes('eeeeeeee «Fix parser»'), 'the header names the commit of the view')
  const card = (id) => [...box.querySelectorAll('.d-note')].find(el => el.dataset.id===id)
  const here = card('here')
  const cells = here?.closest('.d-row.d-notes')?.children
  expect(here && cells?.[1].contains(here) && here.textContent.includes('Changed in this commit') && here.textContent.includes('Line 3 · old'), 'a note the commit rewrote stands in the old column with its label')
  expect(card('late')?.textContent.includes('Outdated · changed in bbbbbbbb'), 'an outdated note in the view names the commit that changed it')
  expect(!card('elsewhere'), 'a thread the view does not show has no card')
  expect(input('notes.review').every(i => JSON.stringify(i.view)===viewOnly) && input('notes.review').length, 'notes.review got the view')
  expect(input('drafts.place').some(i => JSON.stringify(i.view)===viewOnly && i.anchors[0].version===to), 'drafts.place got the view and the version of the draft')
  expect(box.querySelector('.primary .review-count')?.textContent==='3', 'Send counts a never-sent outdated thread')
  box.querySelector('.primary.review-btn').click()
  await frame()
  document.querySelector('[role=menuitem]').click()
  await frame()
  expect(JSON.stringify(sent().at(-1)?.ids.slice().sort())==='["elsewhere","here","late"]' && !sent().at(-1)?.outdated, 'Send all left out a never-sent outdated thread')
  box.querySelector('.review-btn').click()
  await frame()
  const other = [...document.querySelectorAll('.notes-list .notes-item')].find(el => el.textContent.includes('c.txt'))
  expect(other?.textContent.includes('Not in this view'), 'a thread not in this view says so in the list')
  const listed = (text) => [...document.querySelectorAll('.notes-list .notes-item')].find(el => el.querySelector('.path')?.textContent===text)
  expect(listed('b.txt:3')?.textContent.includes('old'), 'the list names the side a view placed a note on')
  expect(listed('b.txt:5')?.textContent.includes('Outdated · changed in bbbbbbbb'), 'the Outdated group names the commit that changed the lines')
  other.querySelector('.notes-open').click()
  await frame()
  expect(calls.some(([name, i]) => name==='review.whole' && i.root==='/view' && i.id==='elsewhere'), 'a click on a thread not in this view opens it in the whole branch')
  const cell = box.querySelector('.diff-lines .d-code[data-new="3"]')
  box.querySelector('.diff-lines').dataset.pick = 'new'
  const range = document.createRange()
  range.selectNodeContents(cell)
  getSelection().removeAllRanges()
  getSelection().addRange(range)
  expect(commit.notes.addFromSelection(), 'a selection in the view opens the editor')
  const area = box.querySelector('textarea')
  area.value = 'look'
  area.dispatchEvent(new Event('input', {bubbles:true}))
  const kept = JSON.parse(localStorage.getItem('git-log.drafts./view')).find(d => d.text==='look')
  expect(kept?.version===to, 'a draft typed in a view keeps the version it was typed on')
  area.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true}))
  await frame()
  expect(input('notes.add').length===1 && JSON.stringify(input('notes.add')[0].view)===viewOnly, 'notes.add got the view')
  commit.dispose()
  const hist = mountDiff(box, {...options, root:'/hist', review:true, branch:'topic', head:file.to, historical:true, source:'src'})
  await frame()
  await frame()
  const source = box.querySelector('.d-note[data-id="src"]')
  expect(source && !source.textContent.includes('changed in') && !source.textContent.includes('Outdated'), 'the original context of a note shows no labels of a view')
  hist.dispose()
  // The Diff tab after WebStorm: icon tools, revision labels, a fold for the lines git left out, no wrap with a scroll bar per half.
  // The layout needs the stylesheet, which the checks above do without.
  const css = document.createElement('link')
  css.rel = 'stylesheet'
  css.href = '/src/ui/styles.css'
  await new Promise((done) => { css.onload = done; document.head.append(css) })
  box.style.cssText = 'width:900px;height:500px;display:flex;flex-direction:column'
  const prefs = []
  const wfile = {path:'w.txt', status:'M', from:'1'.repeat(40), to:'2'.repeat(40), oldBlob:'3'.repeat(40), newBlob:'4'.repeat(40)}
  calls.length = 0
  const ws = mountDiff(box, {...options, root:'/ws', mode:'split', wrap:false, files:[wfile], onPrefs:(...args) => prefs.push(args)})
  await frame()
  await frame()
  const header = box.querySelector('.diff-header')
  expect([...header.querySelectorAll('.tool')].every(b => b.classList.contains('icon-only') && b.getAttribute('aria-label') && !b.textContent.trim()), 'the toolbar is icons with labels')
  expect(header.querySelector('.files-count').textContent === '1/1 file' && header.querySelector('.diff-count').textContent === '1 change', 'files and changes are counted in words: ' + header.querySelector('.diff-count').textContent)
  expect(!box.querySelector('.diff-info') && box.querySelector('.diff-revs').textContent.includes('11111111') && box.querySelector('.diff-revs').textContent.includes('22222222'), 'revision labels replace the hash line')
  const fold = box.querySelector('.d-fold')
  expect(fold?.textContent === '9 unchanged lines' && !box.querySelector('.d-hunk'), 'a fold stands for the lines git left out')
  const lines = box.querySelector('.diff-lines')
  expect(!lines.classList.contains('wrap') && box.querySelectorAll('.diff-hbars .hbar').length === 2, 'no wrap by default, a scroll bar per half')
  const newBar = box.querySelector('.hbar[data-side="new"]')
  expect(newBar.scrollWidth > newBar.clientWidth, 'the long new line overflows its half')
  // As in WebStorm, the halves reach the bottom of the view however few rows the diff has, their scroll bars there.
  const reaches = () => [...box.querySelectorAll('.hbar')].every(bar => Math.abs(bar.getBoundingClientRect().bottom - box.querySelector('.diff-body').getBoundingClientRect().bottom) < 1)
  const oldHalf = box.querySelector('.hbar[data-side="old"]').getBoundingClientRect()
  const codeEdge = box.querySelector('.d-row:not(.d-notes) > .d-code:nth-child(2)').getBoundingClientRect().right
  const lastRow = [...box.querySelectorAll('.d-row')].at(-1).getBoundingClientRect().bottom
  expect(reaches() && box.querySelector('.diff-body').scrollHeight === box.querySelector('.diff-body').clientHeight, 'the scroll bars of a short diff are not at the bottom of the view')
  expect(oldHalf.top === lastRow && oldHalf.right === codeEdge, 'the old half does not go on to the bottom under its code')
  newBar.scrollLeft = 120
  newBar.dispatchEvent(new Event('scroll'))
  const shiftOf = (column) => getComputedStyle(box.querySelector(`.d-row:not(.d-notes) > .d-code:nth-child(${column}) > .cx`)).transform
  expect(shiftOf(4) === 'matrix(1, 0, 0, 1, -120, 0)' && shiftOf(2) === 'matrix(1, 0, 0, 1, 0, 0)', 'scrolling one half leaves the other: ' + shiftOf(2) + ' / ' + shiftOf(4))
  // A sideways wheel over a half's code scrolls that half; over a scroll bar it is left to the bar.
  const oldBar = box.querySelector('.hbar[data-side="old"]')
  oldBar.dispatchEvent(new WheelEvent('wheel', { deltaX: 50, bubbles: true, cancelable: true }))
  expect(newBar.scrollLeft === 120, 'a wheel over the old bar leaves the new half alone')
  box.querySelector('.d-row:not(.d-notes) > .d-code:nth-child(4)').dispatchEvent(new WheelEvent('wheel', { deltaX: 30, bubbles: true, cancelable: true }))
  expect(newBar.scrollLeft === 150, 'a wheel over the new code scrolls the new half: ' + newBar.scrollLeft)
  // A redraw keeps where the halves were scrolled (a note opened or saved redraws the same way).
  header.querySelector('.tool[aria-label^="Show the changes in one column"]').click()
  await frame()
  expect(reaches(), 'the scroll bar of a short unified diff is not at the bottom of the view')
  expect(box.querySelector('.hbar[data-side="new"]').scrollLeft === 150 && shiftOf(3) === 'matrix(1, 0, 0, 1, -150, 0)', 'a redraw keeps the scroll: ' + shiftOf(3))
  header.querySelector('.tool[aria-label^="Show the two versions side by side"]').click()
  await frame()
  const wrapButton = [...header.querySelectorAll('.tool')].find(b => b.getAttribute('aria-label') === 'Wrap long lines')
  wrapButton.click()
  await frame()
  expect(box.querySelector('.diff-lines').classList.contains('wrap') && !box.querySelector('.diff-hbars .hbar') && wrapButton.getAttribute('aria-pressed') === 'true', 'the wrap button wraps')
  expect(JSON.stringify(prefs.at(-1)) === JSON.stringify(['split', false, true]), 'wrapping is remembered: ' + JSON.stringify(prefs.at(-1)))
  box.querySelector('.d-fold').click()
  await frame()
  expect(JSON.stringify(prefs.at(-1)) === JSON.stringify(['split', true, true]) && calls.some(([n, i]) => n==='range.diff' && i.root==='/ws' && i.wholeFile===true), 'a click on a fold shows the whole file')
  ws.dispose()
  // The working copy read again: the same answer leaves the code alone, and brings it back after a failure.
  let fail = false
  const request = window.orca.plugin.request
  window.orca.plugin.request = (name, input) => (name==='range.diff' && fail ? Promise.reject(Error('git is busy')) : request(name, input))
  const working = mountDiff(box, {...options, root:'/working', mode:'split', files:[{...wfile, path:'z.txt', to:'worktree'}]})
  await frame()
  await frame()
  const first = box.querySelector('.d-row')
  expect(box.querySelector('.diff-revs').textContent.includes('Working copy'), 'the new half is the working copy')
  // A jump down a long file scrolls the code alone: were the page taller than the window, the header would leave with it.
  const codeBody = box.querySelector('.diff-body')
  ;[...box.querySelectorAll('.d-row')].at(-1).scrollIntoView({ block: 'center' })
  expect(codeBody.scrollTop > 0 && scrollY === 0, `the page scrolled by ${scrollY} px, the code by ${codeBody.scrollTop} px`)
  codeBody.scrollTop = 0
  await frame()
  expect(reaches() && codeBody.scrollHeight > codeBody.clientHeight, 'the scroll bars of a long diff stay at the bottom of the view')
  await working.reload()
  expect(box.querySelector('.d-row') === first, 'the same diff is not drawn again')
  fail = true
  await working.reload()
  expect(box.querySelector('.diff-body').textContent === 'git is busy', 'a failure is told')
  fail = false
  await working.reload()
  expect(box.querySelector('.d-row'), 'the same diff comes back after a failure')
  working.dispose()
  {
    // Notes there need no review: the button to write one, the version the diff was read at, and the uncommitted files as the view.
    calls.length = 0
    const blob = 'd'.repeat(40)
    window.orca.plugin.request = async (name, input) => {
      const answer = await request(name, input)
      return name==='range.diff' ? {...answer, oldBlob:'1'.repeat(40), newBlob:blob} : answer
    }
    const noted = mountDiff(box, {...options, root:'/working', mode:'split', working:true, branch:'topic', head:to, files:[{path:'b.txt', status:'M', from:to, to:'worktree'}]})
    await frame()
    await frame()
    expect(box.querySelector('.review-btn') && calls.find(([name])=>name==='notes.review')[1].view.to==='worktree', 'the notes of the uncommitted files are asked for')
    box.querySelector('.diff-lines').dataset.pick = 'new'
    const picked = document.createRange()
    picked.selectNodeContents(box.querySelector('.diff-lines .d-code[data-new="3"]'))
    getSelection().removeAllRanges()
    getSelection().addRange(picked)
    expect(noted.notes.addFromSelection() && noted.notes.writing(), 'a selection opens the editor')
    const area = box.querySelector('.d-note-input')
    area.value = 'why?'
    area.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true, cancelable:true}))
    await frame()
    const saved = calls.find(([name])=>name==='notes.add')?.[1]
    expect(saved?.draft.blob===blob && saved.draft.rev===to && saved.view.to==='worktree' && !noted.notes.writing(), 'the note is about the version shown: ' + JSON.stringify(saved))
    window.orca.plugin.request = request
    noted.dispose()
  }
  // Orca's editor zoom: the code takes the new size, and the line at the top of the view stays there, rows out of view included.
  const zoomed = mountDiff(box, {...options, root:'/zoom', mode:'split', wholeFile:true, files:[{...wfile, path:'z.txt'}]})
  await frame()
  await frame()
  const pane = box.querySelector('.diff-body')
  pane.scrollTop = 6000
  await frame()
  const topRow = () => [...box.querySelectorAll('.d-row')].findIndex(row => row.getBoundingClientRect().bottom > pane.getBoundingClientRect().top + 1)
  const topBefore = topRow()
  for (const size of ['14px', '15px', '18px', '13px']) {
    zoomed.keepPlace(() => document.documentElement.style.setProperty('--editor-size', size))
    // Rows that come near the view are laid out over the next frames.
    for (let i = 0; i < 6; i++) await frame()
    // Row 2 was drawn before the scroll and is far out of view now.
    const [far, line] = [box.querySelectorAll('.d-row')[2].getBoundingClientRect().height, parseFloat(getComputedStyle(box.querySelector('.diff-lines')).lineHeight)]
    expect(far === line, `a row out of view is ${far}px tall at ${size}, a line ${line}px`)
    expect(getComputedStyle(box.querySelector('.diff-lines')).fontSize === size && topBefore > 200 && topRow() === topBefore, `zoom to ${size} moved the view from row ${topBefore} to ${topRow()}`)
  }
  document.documentElement.style.removeProperty('--editor-size')
  zoomed.dispose()
  // An added file has no old version: its half says so.
  const added = mountDiff(box, {...options, root:'/added', files:[file], wrap:false})
  await frame()
  await frame()
  expect(box.querySelector('.diff-rev .hash')?.textContent === 'empty', 'the old half of an added file is empty: ' + box.querySelector('.diff-rev .hash')?.textContent)
  added.dispose()
  // A note's text: one outline across the spans highlighting cuts it into.
  const marked = mountDiff(box, {...options, review:true, branch:'topic', head:file.to})
  await frame()
  await frame()
  const marks = [...box.querySelectorAll('.note-mark')]
  expect(marks.length && marks[0].classList.contains('note-mark-start') && marks.at(-1).classList.contains('note-mark-end'), 'the mark of a note has its edges')
  marked.dispose()
  localStorage.setItem('git-log.drafts./stale', JSON.stringify([{key:'s1', branch:'topic', version:file.to, anchor:{...note}, text:'kept', start:'', images:[]}]))
  calls.length = 0
  const stale = mountDiff(box, {...options, root:'/stale', review:true, branch:'topic', head:file.to})
  await frame()
  await frame()
  const notesButton = () => box.querySelector('.review-btn:not(.primary)')
  expect(notesButton() && !notesButton().classList.contains('notes-warn') && !notesButton().title.includes('could not be loaded'), 'a tab on an older HEAD says nothing until it is built anew: ' + notesButton()?.title)
  expect(calls.some(([name, i]) => name==='drafts.place' && i.root==='/stale'), 'the stale tab placed its draft')
  expect(calls.some(([name, i]) => name==='review.diffRefresh' && i.root==='/stale' && !('view' in i)), 'a tab on an older HEAD asks to be built anew')
  stale.dispose()
  const broken = mountDiff(box, {...options, root:'/broken', review:true, branch:'topic', head:file.to})
  await frame()
  await frame()
  expect(notesButton()?.classList.contains('notes-warn') && notesButton().title.includes('could not be loaded: disk full'), 'another failure is still told: ' + notesButton()?.title)
  broken.dispose()
}
run().then(()=>fetch('/result',{method:'POST',body:'ok'}),error=>fetch('/result',{method:'POST',body:String(error.stack)}))
