// @vitest-environment jsdom
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,expect,it,vi} from 'vitest';
import SourceLibraryPage from './SourceLibraryPage';
import {api} from '../lib/api';
afterEach(()=>{cleanup();vi.restoreAllMocks();});
it('keeps unsaved candidates separate, permits explicit save and attach, and reads only expanded source',async()=>{
 const snapshot={id:'snap',title:'Проверенный материал',url:'https://example.com/p',kind:'url',captured_at:'2026-12-27T00:00:00Z',capturedAt:'2026-12-27T00:00:00Z',folderId:null,isSource:1,isDocument:0,originalSize:null,admitted_at:'2026-12-27T00:00:00Z',reusable_web:1};
 const get=vi.spyOn(api,'get').mockImplementation(async path=>{
  if(path.includes('candidates'))return {sources:[{id:'raw',title:'Неразобранный материал',notebook_id:'nb',notebook_title:'Исследование'}]} as never;
  if(path.includes('/snap'))return {...snapshot,chunks:[{ordinal:0,content:'Нужный текст источника'}]} as never;
  return {folders:[],allFolders:[],materials:[snapshot]} as never;
 });
 vi.spyOn(api,'listNotebooks').mockResolvedValue({notebooks:[{id:'nb',title:'Исследование'}]} as never);
 const post=vi.spyOn(api,'post').mockResolvedValue(snapshot as never);
 render(<MemoryRouter><QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><SourceLibraryPage/></QueryClientProvider></MemoryRouter>);
 await screen.findByText('Проверенный материал');
 expect(get.mock.calls.some(c=>c[0].includes('/snap'))).toBe(false);
 fireEvent.click(screen.getByText('Проверенный материал'));
 expect(await screen.findByText('Нужный текст источника')).toBeInTheDocument();
 fireEvent.click(await screen.findByText('Сохранить'));
 await waitFor(()=>expect(post).toHaveBeenCalledWith('/api/library/sources',{notebookId:'nb',sourceId:'raw'}));
 fireEvent.change(screen.getByRole('combobox',{name:'Добавлять в блокнот'}),{target:{value:'nb'}});
 fireEvent.click(screen.getByText('В блокнот'));
 await waitFor(()=>expect(post).toHaveBeenCalledWith('/api/notebooks/nb/library/snap',{}));
});
