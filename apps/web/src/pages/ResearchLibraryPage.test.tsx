// @vitest-environment jsdom
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,expect,it,vi} from 'vitest';
import ResearchLibraryPage from './ResearchLibraryPage';
import {api} from '../lib/api';
afterEach(()=>{cleanup();vi.restoreAllMocks();});
it('shows saved reports and loads all pages only when a report is opened',async()=>{
 const get=vi.spyOn(api,'get').mockImplementation(async path=>{
  if(path==='/api/library/reports')return {reports:[{id:'r',notebookId:'nb',title:'Проверенный отчёт',createdAt:'2026-12-28T00:00:00Z',format:'overview',sourceCount:5}]} as never;
  if(path.endsWith('/sources'))return {materials:[]} as never;
  if(path.includes('offset=0'))return {text:'# Результаты\n\n',nextOffset:12} as never;
  return {text:'Полный вывод',nextOffset:null} as never;
 });
 render(<MemoryRouter><QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><ResearchLibraryPage/></QueryClientProvider></MemoryRouter>);
 const btn=await screen.findByText('Проверенный отчёт');expect(get).toHaveBeenCalledTimes(1);fireEvent.click(btn);expect(await screen.findByText('Полный вывод')).toBeInTheDocument();expect(get).toHaveBeenCalledTimes(4);
});
