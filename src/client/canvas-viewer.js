// @ts-check
import { parseCanvas } from './canvas.js';

/** An offline example should work even in an empty project.
 * @param {boolean} night */
function landscape(night) {
  const canvas = document.createElement('canvas');
  canvas.width = 180;
  canvas.height = 120;
  const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
  ctx.fillStyle = night ? '#293b62' : '#ffe6c1';
  ctx.fillRect(0, 0, 180, 120);
  ctx.fillStyle = night ? '#fef4d3' : '#ec805e';
  ctx.beginPath(); ctx.arc(night ? 50 : 121, 38, 18, 0, Math.PI*2); ctx.fill();
  for (const [index, color] of (night ? ['#637ca7','#375380','#182947'] : ['#df9d76','#b46655','#603d4a']).entries()) {
    ctx.fillStyle = color;
    ctx.beginPath(); ctx.moveTo(0, 120);
    for (let x = 0; x <= 180; x++) ctx.lineTo(x, 59 + index * 21 + 13 * Math.sin(x/38 + index*2));
    ctx.lineTo(180,120); ctx.fill();
  }
  return canvas.toDataURL();
}

const samples = {
  '列表': { type:'list', title:'阅读清单', items:[
    { title:'JSON Canvas 1.0', description:'了解节点、分组与连接线的格式', tag:'规范', url:'https://jsoncanvas.org/spec/1.0/' },
    { title:'Natural Earth', description:'查看离线地图使用的公开地理数据', tag:'地图', url:'https://www.naturalearthdata.com/' },
  ] },
  '地图': { type:'map', title:'城市坐标', markers:[
    {name:'上海', lat:31.23,lng:121.47}, {name:'首尔',lat:37.56,lng:126.98}, {name:'东京',lat:35.68,lng:139.69},
  ] },
  '图集': { type:'gallery', title:'山间光影', get images() {
    return [{ src:landscape(false), caption:'晨光' }, { src:landscape(true), caption:'月色' }];
  } },
  '图表': {type:'chart', title:'每周交付 · 示例', chartType:'line', labels:['周一','周二','周三','周四','周五'],
    series:[{name:'完成',data:[2,5,3,7,9]}, {name:'计划',data:[3,4,5,6,7]}]},
  '组合': {type:'tabs', title:'迭代看板 · 示例', blocks:[
    {title:'任务', type:'checklist', items:[{title:'需求确认',checked:true},'功能验证','发布']},
    {title:'进度', type:'table', columns:['项目','进度'],rows:[['桌面端','95%'],['Web','80%']]},
  ]},
  'Obsidian': { nodes:[
    {id:'area', type:'group', x:-30, y:0, width:610, height:230, label:'资料整理',color:'5'},
    {id:'note',type:'text', x:0, y:40, width:212,height:135,text:'**结构化笔记**\n\n从画布开始，连接资料与想法。',color:'4'},
    {id:'doc',type:'file', x:338, y:35,width:210,height:66,file:'笔记.md',subpath:'#提纲'},
    {id:'source',type:'link',x:338,y:124,width:210,height:76,url:'https://jsoncanvas.org/'},
  ],edges:[
    {id:'e1',fromNode:'note',fromSide:'right',toNode:'doc',toSide:'left',label:'整理',color:'4'},
    {id:'e2',fromNode:'note',fromSide:'right',toNode:'source',toSide:'left',label:'来源'},
  ]},
};

/** Local-only file picker. This never writes to the transcript or contacts a provider.
 * @param {(card:import('./canvas-model.js').CanvasSpec) => void} show */
export function canvasPicker(show) {
  const box = document.createElement('div');
  box.className = 'kc-picker';
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.accept = '.canvas,.json,.geojson,application/json';
  picker.hidden = true;
  const actions = document.createElement('div');
  actions.className = 'kc-examples';
  const editor = document.createElement('textarea');
  editor.spellcheck = false;
  editor.placeholder = '粘贴 Canvas JSON，或从上面选择示例';
  editor.setAttribute('aria-label','Canvas JSON');
  const note = document.createElement('div');
  note.setAttribute('role','status');
  const submit = document.createElement('button');
  const choose = document.createElement('button');
  submit.type = choose.type = 'button';
  choose.textContent = '打开 .canvas 文件';
  submit.textContent = '预览';
  const hint = '仅在本机预览，不会发送给模型。图片路径相对于当前项目。';
  note.textContent = hint;
  function preview() {
    const card = parseCanvas(editor.value, true);
    if (!card) {
      note.textContent = '无法预览，请检查 JSON 格式、画布类型和数据大小。';
      note.setAttribute('role', 'alert');
      return;
    }
    note.setAttribute('role','status');
    note.textContent = hint;
    show(card);
  }
  for (const [name, json] of Object.entries(samples)) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = name;
    b.onclick = () => { editor.value = JSON.stringify(json,null,2); preview(); };
    actions.append(b);
  }
  choose.onclick = () => picker.click();
  picker.onchange = async () => {
    const file = picker.files?.[0];
    if (!file) return;
    picker.value = '';
    if (file.size > 4_000_000) { note.textContent = '请选择不超过 4 MB 的文件。'; return; }
    try { editor.value = await file.text(); preview(); }
    catch { note.textContent = '文件无法读取，请重新选择。'; }
  };
  submit.onclick = preview;
  const bottom = document.createElement('div');
  bottom.className = 'kc-picker-bar';
  bottom.append(choose,submit);
  box.append(actions,editor,picker,bottom,note);
  return box;
}
