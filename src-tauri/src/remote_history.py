"""Read session metadata only. Called with isolated Python and a Mac-configured root."""
import datetime, json, re, sqlite3, sys
from pathlib import Path
from urllib.parse import unquote, urlsplit
from contextlib import closing

def catalog(root, home):
    original = root
    root = root.resolve(strict=True)
    if not root.is_dir() or root == root.parent:
        raise ValueError()
    rows = {}
    def add(agent, sid, folder, title, stamp):
        if not re.fullmatch(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}', sid):
            return
        folder = Path(folder)
        if not folder.is_absolute() or not {root,original}.intersection((folder, *folder.parents)):
            return
        try:
            cwd = folder.resolve(strict=True)
            relative = cwd.relative_to(root)
            if not cwd.is_dir() or any(x.startswith('.') for x in relative.parts):
                return
            if isinstance(stamp, str):
                stamp = datetime.datetime.fromisoformat(stamp.replace('Z','+00:00')).timestamp()
            title = ' '.join((title or '').split())[:100]
            if re.search(r'(?i)password|token|secret|api.?key|密码|令牌|密钥|私钥|bearer ', title):
                title = '敏感标题已隐藏'
            rows[agent,sid] = dict(agent=agent, sid=sid, cwd=str(cwd), folder=str(relative),
                                   title=title or '未命名对话', time=int(stamp))
        except (OSError,ValueError,TypeError,RuntimeError):
            pass

    def query(file,sql):
        if file.is_file():
            try:
                with closing(sqlite3.connect(file.as_uri()+'?mode=ro',uri=True,timeout=.4)) as db:
                    yield from db.execute(sql)
            except sqlite3.Error:
                if not Path(str(file)+'-wal').exists():
                    try:
                        with closing(sqlite3.connect(file.as_uri()+'?immutable=1',uri=True)) as db:
                            yield from db.execute(sql)
                    except sqlite3.Error:
                        pass
    agy=home/'.gemini/antigravity-cli'
    for sid,title,uris,stamp in query(agy/'conversation_summaries.db',"""select conversation_id,title,workspace_uris,last_modified_time
        from conversation_summaries where step_count>0 and nesting_depth=0 and parent_conversation_id=''
        and conversation_id not in (select conversation_id from conversations_fts where archived=1 or archived='1')"""):
        try:
            for uri in json.loads(uris or '[]') or []:
                u=urlsplit(uri)
                if u.scheme=='file' and u.netloc in ('','localhost'):
                    add('AGYR',sid,unquote(u.path),title,stamp)
        except (ValueError,TypeError):
            continue
    for sid,cwd,title,stamp in query(home/'.codex/state_5.sqlite',
        "select id,cwd,title,updated_at from threads where archived=0 and source not like '%subagent%'"):
        add('Codex',sid,cwd,title,stamp)
    for group in (home/'.grok/sessions').glob('*'):
        folder=Path(unquote(group.name))
        if not {root,original}.intersection((folder,*folder.parents)) or group.is_symlink():
            continue
        for file in group.glob('*/summary.json'):
            try:
                if file.is_symlink() or file.parent.is_symlink() or file.stat().st_size>512000:
                    continue
                item=json.loads(file.read_bytes())
                info=item['info']
                if info['id']==file.parent.name and Path(info['cwd'])==folder:
                    add('Grok',info['id'],info['cwd'],item.get('session_summary'),item['updated_at'])
            except (OSError,KeyError,ValueError,TypeError):
                pass
    result=[]
    counts={}
    for row in sorted(rows.values(),key=lambda r:-r['time']):
        agent=row['agent']
        if counts.get(agent,0)<100:
            result.append(row)
            counts[agent]=counts.get(agent,0)+1
    return result

if __name__=='__main__':
    print(json.dumps(catalog(Path(sys.argv[1]),Path.home()),ensure_ascii=False))
