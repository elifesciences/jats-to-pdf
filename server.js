/* --- JATS XML to PDF Conversion ---
This server exposes a POST endpoint to receive XML, 
and runs a two-stage pipeline:
 [JATS XML]  --->  [HTML] (via xslt in saxon-js)
   [HTML]    --->   [PDF] (via paged-js cli)
to return a PDF
*/

import express, { text as expressText } from 'express';
import { exec } from 'child_process';
import { pipeline } from 'stream';
import { fileURLToPath } from 'url';
import fs from 'fs';
import path from 'path';
import tmp from 'tmp';
import SaxonJS from 'saxon-js';
import { preprocess } from './preprocess.js';

const { readFileSync, mkdirSync, existsSync, writeFileSync, createReadStream, unlinkSync } = fs;
const { dirname, join } = path;
const { fileSync } = tmp;

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
const port = 3000;

const XSL_STYLESHEET = join('xsl', 'jats-to-html.xsl');
const COMPILED_SEF = join('xsl', 'jats-to-html.sef.json');
let COMPILED_STYLESHEET = null;

const MAX_CONCURRENT_JOBS = 2;
let activeJobs = 0;
const waitingJobs = [];

function acquireSlot() {
    if (activeJobs < MAX_CONCURRENT_JOBS) {
        activeJobs++;
        return Promise.resolve();
    }
    return new Promise(resolve => waitingJobs.push(resolve));
}

function releaseSlot() {
    const next = waitingJobs.shift();
    if (next) {
        next();
    } else {
        activeJobs--;
    }
}

const ADDITIONAL_SCRIPTS = [
    join('paged-js', 'js', 'csstree.js'),
    join('paged-js', 'js', 'elife-custom-scripts.js'),
    join('paged-js', 'js', 'pagedjs-fill-page.js'),
    join('paged-js', 'js', 'pagedjs-plugin-baseline.js'),
];
const MAIN_CSS = join('paged-js', 'print.css');

async function initializeAssets() {
    const requiredFiles = [...ADDITIONAL_SCRIPTS, ...MAIN_CSS];
    requiredFiles.forEach(filePath => {
        const dir = dirname(filePath);
        if (dir !== '.') {
            mkdirSync(dir, { recursive: true });
        }
    });
    if (!existsSync(join(__dirname, 'paged-js', 'js', 'mathjax', 'mml-chtml-nofont.js'))) {
        copyMathJaxAssets();
    }
    if (!existsSync(XSL_STYLESHEET)) {
        console.error(`\nCritical error: XSL file not found at: ${XSL_STYLESHEET}`);
        process.exit(1);
    }
    try {
        console.log("Compiling XSLT Stylesheet to SEF...");
        await compileXsl();
        console.log("XSL Compilation successful.");
    } catch (e) {
        console.error(`\nCritical XSL compilation error: ${e.message}`);
        process.exit(1);
    }
    try {
        const sefContent = readFileSync(COMPILED_SEF, 'utf8');
        COMPILED_STYLESHEET = JSON.parse(sefContent);
    } catch (e) {
        console.error(`\nCRITICAL ERROR: Failed to load or parse SEF file (${COMPILED_SEF}): ${e.message}. Shutting down.`);
        process.exit(1);
    }
}

function copyMathJaxAssets() {
    const destDir = join(__dirname, 'paged-js', 'js', 'mathjax');
    mkdirSync(destDir, { recursive: true });
    writeFileSync(
        join(destDir, 'mml-chtml-nofont.js'),
        readFileSync(join(__dirname, 'node_modules', 'mathjax', 'mml-chtml-nofont.js'))
    );
}

export async function compileXsl() {
    return new Promise((resolve, reject) => {
        const cliPath = join(__dirname, 'node_modules', '.bin', 'xslt3');
        const command = `${cliPath} -xsl:${XSL_STYLESHEET} -export:${COMPILED_SEF} -nogo`;

        exec(command, (error, stdout, stderr) => { 
            if (error) {
                console.error(`xslt3 CLI compilation failed: ${error.message}`);
                console.error(`Stdout: ${stdout}`);
                console.error(`Stderr: ${stderr}`);
                return reject(new Error(`XSLT compilation failed`));
            }
            if (stderr) {
                console.warn(`xslt3 CLI warnings:\n${stderr}`);
            }
            resolve();
        });
    });
}

/**
 * Runs the XSL transformation to convert XML to HTML
 * @param {string} xmlContent
 * @param {string} compiledStylesheet - A SEF JSON object
 * @returns {Promise<string>}
 */
export async function xslTransform(xmlContent, compiledStylesheet) {
    return new Promise((resolve, reject) => {
        try {
            const result = SaxonJS.transform({
                stylesheetInternal: compiledStylesheet,
                sourceText: xmlContent,
                destination: "serialized"
            }, "sync");

            if (result.errorMessage) {
                 reject(new Error(`Saxon-JS Error: ${result.errorMessage}`));
                 return;
            }

            resolve(result.principalResult);

        } catch (error) {
            reject(new Error(`XSLT Transformation Failed: ${error.message}`));
        }
    });
}

/**
 * Runs the paged-js CLI to convert HTML to PDF
 * @param {string} htmlPath
 * @param {string} outputPath
 * @param {boolean} htmlOnly
 * @returns {Promise<void>}
 */
export async function generatePDF(htmlPath, outputPath, htmlOnly = false) {
    return new Promise((resolve, reject) => {
        const cliPath = join(__dirname, 'node_modules', '.bin', 'pagedjs-cli');
        const scripts = ADDITIONAL_SCRIPTS.map(s => `--additional-script ${join(__dirname, s)}`).join(' ');
        const styles = `--style ${join(__dirname, MAIN_CSS)}`;
        const htmlFlag = htmlOnly ? '--html' : '';
        const browserArgs = '--browserArgs "--disable-dev-shm-usage"';
        const command = `${cliPath} ${htmlPath} ${scripts} ${styles} -o ${outputPath} ${htmlFlag} ${browserArgs}`.trim();

        if (process.env.NODE_ENV !== 'test') {
            console.log(`Running Paged.js CLI: ${command}`);
        }
        exec(command, { maxBuffer: 1024 * 5000 }, (error, stdout, stderr) => {
            if (error) {
                // Ignore benign errors
                if (fs.existsSync(outputPath)) {
                    return resolve();
                }
                console.error(`Paged.js CLI failed: ${error.message}`);
                console.error(`Stdout: ${stdout}`);
                console.error(`Stderr: ${stderr}`);
                return reject(new Error(`PDF Generation Failed: ${error.message}`));
            }
            if (process.env.NODE_ENV !== 'test') {
                const renderingSummary = stderr.split('\n').find(line => line.includes('Rendering') && line.includes('pages took'));
                if (renderingSummary) {
                    console.log(renderingSummary.trim());
                }
            }
            resolve();
        });
    });
}

/**
 * Checks a generated PDF for the "Peer reviews" section heading using pdftotext.
 * Returns an array of warning strings for any issues found, or an empty array.
 * @param {string} pdfPath
 * @returns {Promise<string[]>}
 */
export async function checkPdfTruncation(pdfPath) {
    return new Promise((resolve) => {
        exec(`pdftotext "${pdfPath}" -`, (error, stdout) => {
            if (error) {
                console.warn(`pdftotext truncation check failed: ${error.message}`);
                return resolve([]);
            }
            const warnings = [];
            if (!/^\s*Peer reviews\s*$/m.test(stdout)) {
                warnings.push('PDF may be truncated: "Peer reviews" section not found');
            }
            // Add more checks here?
            resolve(warnings);
        });
    });
}

function cleanupFiles(filesToClean) {
     filesToClean.filter(f => f && existsSync(f));
     filesToClean.forEach(f => {
         try {
            unlinkSync(f);
         } catch (e) {
            console.error(`Failed to clean up file ${f}: ${e.message}`);
         }
     });
}

app.use(express.json());
app.use(expressText({ type: 'application/xml', limit: '5mb' }));
app.use(express.static('public'));

app.post('/', async (req, res) => {
    if (!req.body) {
        return res.status(400).send({ error: 'No XML content provided in the request body.' });
    }
    if (typeof req.body !== 'string' || req.body.length === 0) {
        return res.status(400).send({ error: 'Input must be a non-empty XML document.' });
    }

    const xmlContent = req.body;
    let tempXML = null;
    let tempHTML = null;
    let tempHTMLMeasured = null;
    let tempPDF = null;

    if (activeJobs >= MAX_CONCURRENT_JOBS) {
        console.log(`All ${MAX_CONCURRENT_JOBS} conversion slots busy; queueing request (${waitingJobs.length + 1} waiting)`);
    }
    await acquireSlot();
    let slotReleased = false;
    const finishJob = () => {
        if (slotReleased) return;
        slotReleased = true;
        releaseSlot();
        cleanupFiles([tempXML, tempHTML, tempHTMLMeasured, tempPDF]);
    };

    if (req.socket.destroyed) {
        console.log('Client disconnected while queued; skipping conversion');
        return finishJob();
    }

    try {
        tempXML = fileSync({ prefix: 'input-', postfix: '.xml', keep: false }).name;
        const pagedJsPath = join(__dirname, 'paged-js');
        const jobId = Math.random().toString(36).substring(2, 8);
        tempHTML = join(pagedJsPath, `output-${jobId}.html`);
        tempHTMLMeasured = join(pagedJsPath, `output-${jobId}-measured.html`);
        tempPDF = fileSync({ prefix: 'final-', postfix: '.pdf', keep: true }).name;

        console.log("Starting XSLT transformation...");
        const htmlContent = await xslTransform(xmlContent, COMPILED_STYLESHEET);
        writeFileSync(tempHTML, htmlContent);
        console.log(`HTML written to ${tempHTML}`);

        const { warnings, info } = await preprocess(tempHTML, tempHTMLMeasured);

        console.log("Starting PDF generation...");
        await generatePDF(tempHTMLMeasured, tempPDF);
        console.log(`PDF successfully generated to ${tempPDF}`);

        const truncationWarnings = await checkPdfTruncation(tempPDF);
        warnings.push(...truncationWarnings);

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename=document.pdf');
        if (warnings.length > 0) {
            res.setHeader('X-Warnings', warnings.join('; '));
        }
        if (info.length > 0) {
            res.setHeader('X-Info', info.join('; '));
        }
        
        pipeline(createReadStream(tempPDF), res, (err) => {
            if (err) {
                console.error(`PDF stream error: ${err.message}`);
            }
            finishJob();
        });

    } catch (error) {
        console.error("Pipeline error:", error.message);
        if (!res.headersSent) {
            res.status(500).send({ error: `Conversion pipeline failed: ${error.message}` });
        }
        finishJob();
    }
});

app.get('/health', (req, res) => {
    res.status(200).json({
        status: "OK",
        timestamp: new Date().toISOString()
    });
});

async function startServer() {
    if (process.env.NODE_ENV !== 'test') {
        try {
            await initializeAssets();
            const server = app.listen(port, () => {
                console.log(`PDF Conversion Service listening on port ${port}`);
                console.log(`POST XML to http://localhost:${port}/ to start conversion.`);
            });

            process.on('SIGTERM', () => {
                console.log('SIGTERM received, shutting down');
                server.close(() => {
                    console.log('Server closed');
                    process.exit(0);
                });
            });
        } catch (error) {
            console.error("Server failed to start:", error.message);
            process.exit(1);
        }
    }
}

startServer();