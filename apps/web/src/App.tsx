import { BrowserRouter, Route, Routes } from 'react-router-dom';
import HomePage from './pages/HomePage';
import ResearchLibraryPage from './pages/ResearchLibraryPage';
import SourceLibraryPage from './pages/SourceLibraryPage';
import NotebookPage from './pages/NotebookPage';
import SharedNotebookPage from './pages/SharedNotebookPage';

export default function App() {
  return (
    <BrowserRouter basename={location.pathname.startsWith('/research/') ? '/research' : '/'}>
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/library" element={<SourceLibraryPage />} />
        <Route path="/reports" element={<ResearchLibraryPage />} />
        <Route path="/notebooks/:id" element={<NotebookPage />} />
        <Route path="/shared/:token" element={<SharedNotebookPage />} />
      </Routes>
    </BrowserRouter>
  );
}
