/* CCTV Walkthrough v1.1.0-dev.1 — local project storage.
   Project records and image Blobs are committed atomically. No network I/O. */
(() => {
  'use strict';
  const DB = 'cctv-walkthrough-projects', DB_VERSION = 1, SCHEMA = 1;
  const LEGACY = 'cctv-checklist';
  const fields = ['name','address','contactName','contactPhone','contactEmail','notes'];
  const actionTypes = ['add','replace','relocate','remove'];
  const id = () => crypto.randomUUID ? crypto.randomUUID() :
    Array.from(crypto.getRandomValues(new Uint8Array(16)), x=>x.toString(16).padStart(2,'0')).join('');
  const blank = () => ({customer:Object.fromEntries(fields.map(k=>[k,''])),galleries:[]});
  let db;
  function text(v) { if(v==null)return ''; if(typeof v!=='string')throw Error('Expected a text field'); return v; }
  function photoBlob(src) {
    if(typeof src!=='string'||!/^data:image\/(jpeg|png|webp|gif|bmp|heic|heif|avif|x-ms-bmp);base64,/i.test(src)) throw Error('Invalid or unsupported image data');
    const pos=src.indexOf(','), mime=src.slice(5,src.indexOf(';')).toLowerCase();
    const bytes=atob(src.slice(pos+1));
    if(!bytes.length)throw Error('Empty image');
    const arr=new Uint8Array(bytes.length);
    for(let i=0;i<bytes.length;i++)arr[i]=bytes.charCodeAt(i);
    return new Blob([arr],{type:mime});
  }
  const toURL = b => new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result);r.onerror=()=>reject(r.error);r.readAsDataURL(b);});
  function normalize(obj) {
    if(!obj||typeof obj!=='object'||!obj.customer||typeof obj.customer!=='object'||Array.isArray(obj.customer)||!Array.isArray(obj.galleries))throw Error('Not a valid walkthrough backup');
    if(obj.schemaVersion!=null&&obj.schemaVersion!==SCHEMA)throw Error('Unsupported backup version');
    const ids=new Set();
    return {customer:Object.fromEntries(fields.map(k=>[k,text(obj.customer[k])])),galleries:obj.galleries.map(g=>{
      if(!g||typeof g!=='object'||!Array.isArray(g.photos)||!g.actions||typeof g.actions!=='object')throw Error('Invalid gallery');
      let gid=typeof g.id==='string'&&g.id&&!ids.has(g.id)?g.id:id(); ids.add(gid);
      const actions=Object.fromEntries(actionTypes.map(k=>{if(g.actions[k]!=null&&typeof g.actions[k]!=='boolean')throw Error('Invalid camera action');return [k,!!g.actions[k]];}));
      g.photos.forEach(photoBlob);
      return {id:gid,name:text(g.name),note:text(g.note),actions,photos:g.photos.slice()};
    })};
  }
  function pack(state, cache=new Map()) {
    return {customer:{...state.customer},galleries:state.galleries.map(g=>({
      id:g.id,name:g.name,note:g.note,actions:{...g.actions},photos:g.photos.map(src=>{
        if(!cache.has(src))cache.set(src,photoBlob(src));return cache.get(src);
      })
    }))};
  }
  async function unpack(data) {
    return {customer:{...data.customer},galleries:await Promise.all(data.galleries.map(async g=>({...g,actions:{...g.actions},photos:await Promise.all(g.photos.map(toURL))})))};
  }
  function open() {
    return new Promise((resolve,reject)=>{
      const req=indexedDB.open(DB,DB_VERSION);
      req.onupgradeneeded=()=>{const d=req.result;d.createObjectStore('projects',{keyPath:'id'});d.createObjectStore('meta');};
      req.onerror=()=>reject(req.error);
      req.onblocked=()=>reject(Error('Database upgrade blocked; close other app tabs and reopen.'));
      req.onsuccess=()=>{db=req.result;db.onversionchange=()=>db.close();resolve();};
    });
  }
  function read(store,key) {
    return new Promise((resolve,reject)=>{const tx=db.transaction(store,'readonly');const req=key===undefined?tx.objectStore(store).getAll():tx.objectStore(store).get(key);req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});
  }
  function mutate(fn) {
    return new Promise((resolve,reject)=>{
      let failure, result;
      const tx=db.transaction(['projects','meta'],'readwrite');
      tx.oncomplete=()=>resolve(result);
      tx.onabort=()=>reject(failure||tx.error||Error('Save transaction aborted'));
      const fail=e=>{failure=e;try{tx.abort();}catch{}};
      try{fn(tx.objectStore('projects'),tx.objectStore('meta'),v=>result=v,fail);}catch(e){fail(e);}
    });
  }
  const makeRecord=(data,projectId=id())=>({id:projectId,schemaVersion:SCHEMA,revision:1,updatedAt:new Date().toISOString(),data});
  async function initialize() {
    await open();
    // Keep the legacy storage key intact, including after a successful migration.
    if(!await read('meta','initialized')){
      const raw=localStorage.getItem(LEGACY);
      let data;
      try{data=pack(raw?normalize(JSON.parse(raw)):blank());}
      catch(e){throw Error('Legacy walkthrough could not be migrated. Its original browser data has not been changed. '+e.message);}
      const rec=makeRecord(data);
      await mutate((p,m,set,fail)=>{
        const req=m.get('initialized');
        req.onsuccess=()=>{try{if(!req.result){p.add(rec);m.put(rec.id,'active');m.put(true,'initialized');}}catch(e){fail(e);}};
      });
    }
    let active=await read('meta','active');
    let r=active?await read('projects',active):null;
    if(!r){const rows=await read('projects');r=rows[0];}
    if(!r)throw Error('No saved project could be loaded');
    return load(r.id);
  }
  async function load(projectId) {
    const r=await read('projects',projectId);
    if(!r||r.schemaVersion!==SCHEMA)throw Error('Project missing or unsupported');
    return {id:r.id,revision:r.revision,updatedAt:r.updatedAt,state:await unpack(r.data)};
  }
  function create(state) {
    const rec=makeRecord(pack(state));
    return mutate((p,m,set)=>{p.add(rec);m.put(rec.id,'active');set({id:rec.id,revision:rec.revision,updatedAt:rec.updatedAt,state});});
  }
  function save(projectId,revision,data) {
    return mutate((p,m,set,fail)=>{
      const req=p.get(projectId);
      req.onsuccess=()=>{try{
        const current=req.result;
        if(!current||current.revision!==revision)throw Error('This project changed in another tab. Export your unsaved copy before reloading.');
        const rec={...current,revision:revision+1,updatedAt:new Date().toISOString(),data};
        p.put(rec);set({revision:rec.revision,updatedAt:rec.updatedAt});
      }catch(e){fail(e);}};
    });
  }
  function select(projectId){return mutate((p,m)=>m.put(projectId,'active'));}
  async function list(){return (await read('projects')).map(r=>({id:r.id,name:r.data.customer.name,updatedAt:r.updatedAt,galleries:r.data.galleries.length})).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));}
  window.WalkthroughStore={blank,id,normalize,pack,initialize,load,create,save,select,list};
})();
