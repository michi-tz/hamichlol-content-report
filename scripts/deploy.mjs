// מפרסם את קובצי הגאדג'ט בהמכלול: כל קובץ ב-src/ נשמר בדף ה-MediaWiki: שלו.
// רץ מה-workflow ‏.github/workflows/deploy.yml אחרי מיזוג ל-main.
//
// משתני סביבה:
//   HAMICHLOL_BOT_USER       שם המשתמש של סיסמת הבוט, למשל "משתמש@deploy"
//   HAMICHLOL_BOT_PASSWORD   סיסמת הבוט (מיוחד:סיסמאות_בוטים)
//   HAMICHLOL_USER_AGENT     ה-User-Agent שפוטר את הבקשות מבדיקת Cloudflare
//   HAMICHLOL_API            (רשות) כתובת ה-API; ברירת מחדל: האתר עצמו
//   DEPLOY_SUBJECT           (רשות) נושא ה-commit, לתקציר העריכה
//   GITHUB_SHA, GITHUB_REPOSITORY, GITHUB_SERVER_URL
//                            (ב-GitHub Actions) ה-commit שמקושר בתקציר
//   DRY_RUN=1                (רשות) רק התחברות והשוואה, בלי לשמור
//
// בלי תלויות: Node 20 ומעלה (fetch ו-getSetCookie).

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.join( path.dirname( fileURLToPath( import.meta.url ) ), '..' );

// קובץ במאגר ← הדף בוויקי
const FILES = [
	[ 'src/Gadget-feedback.js', 'MediaWiki:Gadget-feedback.js' ],
	[ 'src/Gadget-feedback.css', 'MediaWiki:Gadget-feedback.css' ],
];

const API = process.env.HAMICHLOL_API || 'https://www.hamichlol.org.il/w/api.php';
const USER = required( 'HAMICHLOL_BOT_USER' );
const PASSWORD = required( 'HAMICHLOL_BOT_PASSWORD' );
const USER_AGENT = required( 'HAMICHLOL_USER_AGENT' );
const SUBJECT = ( process.env.DEPLOY_SUBJECT || '' ).slice( 0, 200 );
const { GITHUB_SHA, GITHUB_REPOSITORY, GITHUB_SERVER_URL = 'https://github.com' } = process.env;
const DRY_RUN = process.env.DRY_RUN === '1';

function required( name ) {
	const value = process.env[ name ];
	if ( !value ) {
		fail( `חסר משתנה הסביבה ${ name }` );
	}
	return value;
}

function fail( message ) {
	console.error( `::error::${ message }` );
	process.exit( 1 );
}

// עוגיות ה-session בין הבקשות (ההתחברות נשמרת בהן)
const cookies = new Map();

async function api( params, { post = false } = {} ) {
	const body = new URLSearchParams( { format: 'json', formatversion: '2', errorformat: 'plaintext', ...params } );
	const url = post ? API : `${ API }?${ body }`;
	const headers = { 'User-Agent': USER_AGENT };
	if ( cookies.size ) {
		headers.Cookie = [ ...cookies ].map( ( [ k, v ] ) => `${ k }=${ v }` ).join( '; ' );
	}
	if ( post ) {
		headers[ 'Content-Type' ] = 'application/x-www-form-urlencoded';
	}
	let res;
	try {
		res = await fetch( url, { method: post ? 'POST' : 'GET', headers, body: post ? body : undefined, signal: AbortSignal.timeout( 60000 ) } );
	} catch ( error ) {
		fail( `אין תשובה מהאתר (${ params.action }): ${ error.message }` );
	}
	for ( const line of res.headers.getSetCookie() ) {
		const [ pair ] = line.split( ';' );
		const eq = pair.indexOf( '=' );
		cookies.set( pair.slice( 0, eq ).trim(), pair.slice( eq + 1 ).trim() );
	}
	const text = await res.text();
	let data;
	try {
		data = JSON.parse( text );
	} catch {
		const challenge = res.headers.get( 'cf-mitigated' ) === 'challenge' || /Just a moment|cf-chl|challenge-platform/i.test( text );
		fail( challenge ?
			`Cloudflare חסם את הבקשה (HTTP ${ res.status }, ${ params.action }). בדקו שהסוד HAMICHLOL_USER_AGENT תואם לכלל הפטור באתר.` :
			`האתר לא החזיר JSON (HTTP ${ res.status }, ${ params.action }): ${ text.slice( 0, 200 ) }` );
	}
	if ( data.errors ) {
		fail( `שגיאת API (${ params.action }): ${ data.errors.map( ( e ) => `${ e.code }: ${ e.text }` ).join( '; ' ) }` );
	}
	return data;
}

async function token( type ) {
	return ( await api( { action: 'query', meta: 'tokens', type } ) ).query.tokens[ `${ type }token` ];
}

async function login() {
	const result = ( await api( { action: 'login', lgname: USER, lgpassword: PASSWORD, lgtoken: await token( 'login' ) }, { post: true } ) ).login;
	if ( result.result !== 'Success' ) {
		fail( `ההתחברות נכשלה: ${ result.result }${ result.reason ? ` — ${ result.reason }` : '' }` );
	}
	console.log( `מחובר בתור ${ result.lgusername }` );
}

async function currentText( title ) {
	const page = ( await api( { action: 'query', prop: 'revisions', rvprop: 'content', rvslots: 'main', titles: title } ) ).query.pages[ 0 ];
	return page.missing ? null : page.revisions[ 0 ].slots.main.content;
}

// תקציר העריכה. MediaWiki לא הופך כתובת חיצונית בתקציר לקישור (גם לא בסוגריים
// מרובעים), ולכן אם יש באתר קידומת בינוויקי ל-GitHub, ה-commit מקושר דרכה;
// אחרת הכתובת נכתבת כטקסט
async function summary() {
	const text = 'עדכון מ-GitHub' + ( SUBJECT ? `: ${ SUBJECT }` : '' );
	if ( !GITHUB_SHA || !GITHUB_REPOSITORY ) {
		return text;
	}
	const short = GITHUB_SHA.slice( 0, 7 );
	const target = `${ GITHUB_REPOSITORY }/commit/${ GITHUB_SHA }`;
	const base = GITHUB_SERVER_URL.replace( /\/+$/, '' );
	const https = ( url ) => url.replace( /^(https?:)?\/\//, 'https://' );
	const map = ( await api( { action: 'query', meta: 'siteinfo', siprop: 'interwikimap' } ) ).query.interwikimap;
	const github = map.find( ( iw ) => https( iw.url ) === `${ https( base ) }/$1` );
	return text + ( github ? ` ([[:${ github.prefix }:${ target }|${ short }]])` : ` ([${ short }, ${ base }/${ target }])` );
}

async function main() {
	await login();
	const SUMMARY = await summary();
	console.log( `תקציר: ${ SUMMARY }` );
	// קודם בודקים את כל הדפים, כדי שדף חסר לא ישאיר פרסום חלקי
	const changes = [];
	for ( const [ file, title ] of FILES ) {
		const text = await readFile( path.join( ROOT, file ), 'utf8' );
		const current = await currentText( title );
		if ( current === null ) {
			fail( `הדף ${ title } לא קיים באתר. הפרסום לא יוצר דפים חדשים; צרו אותו פעם אחת ידנית.` );
		}
		// MediaWiki מסיר רווחים בסוף הטקסט, ולכן ההשוואה בלעדיהם
		if ( current.trimEnd() === text.trimEnd() ) {
			console.log( `${ title }: ללא שינוי` );
		} else if ( DRY_RUN ) {
			console.log( `${ title }: ישתנה (הרצת ניסיון, לא נשמר)` );
		} else {
			changes.push( [ title, text ] );
		}
	}
	const csrf = changes.length ? await token( 'csrf' ) : null;
	let saved = 0;
	for ( const [ title, text ] of changes ) {
		const edit = ( await api( {
			action: 'edit', title, text, summary: SUMMARY, token: csrf,
			nocreate: '1', assert: 'user', bot: '1', watchlist: 'nochange',
		}, { post: true } ) ).edit;
		if ( edit.result !== 'Success' ) {
			fail( `השמירה של ${ title } נכשלה: ${ JSON.stringify( edit ) }` );
		}
		saved++;
		console.log( edit.nochange ? `${ title }: ללא שינוי` : `${ title }: נשמר, גרסה ${ edit.newrevid }` );
	}
	console.log( DRY_RUN ? 'הרצת ניסיון הסתיימה.' : `הסתיים: ${ saved } דפים עודכנו.` );
}

await main();
