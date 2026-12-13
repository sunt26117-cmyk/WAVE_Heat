import {parseRdsOnTempCurveImportJson} from '../modules/focThermal/lossModel';
import {deviceExchange,libraryFields} from './deviceExchange';

// Attached once to the shared Rds-Tj card, which moves between thermal tabs.
export function mountLibraryControls(sync:()=>void) {
  const card=document.getElementById('sharedRdsOnTjModuleCard');
  if (!card || card.querySelector('#waveDeviceChoice')) return;
  const panel=document.createElement('div');
  panel.className='space-y-1 text-[11px]';
  panel.innerHTML='<div class="flex flex-wrap gap-1"><select id="waveDeviceChoice" class="bg-well max-w-48"></select><button class="text-cyan-300" type="button">从选型库载入</button></div><p class="text-amber-300">载入将更新共享 Rds 曲线并清除旧器件开关能量。请重新核实栅压和 DPT 数据。</p>';
  card.insertBefore(panel,card.children[1]);
  const select=panel.querySelector('select')!, note=panel.querySelector('p')!;
  let last='';
  function refresh(){
    const signature=JSON.stringify(deviceExchange.devices());
    if(signature===last)return;
    last=signature;
    select.replaceChildren();
    deviceExchange.devices().forEach((d,i)=>d.static_params.rds_on_table.forEach((row,j)=>{
      if (row.typ_mOhm) select.add(new Option(d.meta.part_number+' · '+row.vgs_V+' V / '+(row.tj_test_C??25)+' °C',i+':'+j));
    }));
    if (panel.dataset.applied) {
      note.textContent='器件库已更新，当前表单仍为上次快照，请重新核对或载入。';
      const chk=document.getElementById('focRdsConfirmedChk') as HTMLInputElement|null;
      if(chk) chk.checked=false;
      sync();
    }
  }
  refresh();deviceExchange.subscribe(refresh);
  panel.querySelector('button')!.onclick=()=>{
    try {
      const [i,j]=select.value.split(':').map(Number);
      const d=deviceExchange.devices()[i];
      const values=libraryFields(d,j);
      if (values.focRdsTempCurveJsonInput) parseRdsOnTempCurveImportJson(values.focRdsTempCurveJsonInput);
      for (const [id,value] of Object.entries(values)){
        const el=document.getElementById(id) as HTMLInputElement|null;
        if(el) el.value=value==null?'':String(value);
      }
      for (const id of ['focRdsConfirmedChk','focEonIncludesQrrChk','focEossIncludedChk']){
        const el=document.getElementById(id) as HTMLInputElement|null;
        if(el) el.checked=false;
      }
      sync();
      panel.dataset.applied=d.meta.part_number;
      note.textContent=d.meta.part_number+' · '+Number(values.focRdsInput).toFixed(3)+' mΩ @25°C。'+
        (values.focRdsTempCurveJsonInput?'':'无归一曲线，核对 α。')+
        (values.focQrrInput==null?'Qrr 缺失。':'')+(values.focVsdInput==null?'Vsd 缺失。':'')+
        '仅载入现有字段，须核实实际 Vgs、开关能量、热阻和独立 DPT 表。';
    } catch(e){note.textContent=String(e);}
  };
}
