import test from 'node:test';
import assert from 'node:assert/strict';
import {portable, validate} from './portable.mjs';
const data = {name:'private', prefix:'PRIVATE', fields:{
  title:{type:'text',default:'PRIVATE',description:'PRIVATE'},
  private:{type:'relation',target:'private',human:'rw',ai:'r'},
  status:{type:'select',options:['PRIVATE','done'],default:'PRIVATE'},
}, ui:{columns:['title','private'], 'x-agentpwa':{private:'PRIVATE'}},records:['PRIVATE']};

test('構造・権限と参照だけを移し、固有名や初期値は出さない',()=>{
  const template = validate(portable([data]));
  assert.doesNotMatch(JSON.stringify(template),/private/i);
  assert.deepEqual(template.tables[0].fields.field2,{type:'relation',target:'table1',human:'rw',ai:'r'});
  assert.deepEqual(template.tables[0].ui.columns,['title','field2']);
});
test('未知の項目、パス、権限、外部参照と重複を拒む',()=>{
  for (const patch of [{records:[]},{label:'file:///tmp/test'},{human_delete:'yes'},{script:'run()'}]) {
    const template = portable([data]);
    Object.assign(template.tables[0],patch);
    assert.throws(()=>validate(template));
  }
  assert.throws(()=>portable([data,data]));
  assert.throws(()=>portable([{...data,name:'other'}]));
});
