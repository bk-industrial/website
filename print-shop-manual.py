#!/usr/bin/env python3
import os
import sys
import subprocess
import argparse
from pathlib import Path
import re
from concurrent.futures import ProcessPoolExecutor, as_completed

# Configuration
SUPPORTED_EXTENSIONS = {'.md', '.markdown'}
DEFAULT_OUTPUT_DIR = "pdf_export"

class HugoPDFConverter:
    def __init__(self, content_dir, output_dir, 
                 pandoc_args=None, verbose=False):
        self.content_dir = Path(content_dir).resolve()
        self.output_dir = Path(output_dir).resolve()
        self.pandoc_args = pandoc_args or []
        self.verbose = verbose
        self.stats = {'success': 0, 'failed': 0, 'skipped': 0, 'errors': []}
        
    def find_markdown_files(self):
        """Recursively find all markdown files in content directory"""
        markdown_files = []
            
        for ext in SUPPORTED_EXTENSIONS:
            markdown_files.extend(self.content_dir.glob(f"**/*{ext}"))
            
        # Filter out index files if you want (optional)
        # markdown_files = [f for f in markdown_files if not f.name.startswith('_')]
        
        return sorted(markdown_files)
    
    def generate_output_filename(self, md_file):
        """Generate output PDF filename based on original path"""
        # use directory name + original filename
        parent_name = md_file.parent.name
        if parent_name == self.content_dir.name:
            # File is directly in content root
            pdf_name = f"{md_file.stem}.pdf"
        else:
            pdf_name = f"{parent_name}_{md_file.stem}.pdf"
            
        return self.output_dir / pdf_name
    
    def fix_image_paths(self, content, md_file):
        """Fix image paths to work with Pandoc"""
        # Convert Hugo-style image paths to relative or absolute paths
        # Look for markdown image syntax: ![alt](path)
        
        def replace_path(match):
            alt_text = match.group(1)
            img_path = match.group(2)
            
            # Handle Hugo static directory references
            if img_path.startswith('/'):
                # Remove leading slash and try static directory
                static_path = self.content_dir.parent / 'static' / img_path.lstrip('/')
                if static_path.exists():
                    return f'![{alt_text}]({static_path})'
            
            # Try relative path from content directory
            absolute_img = (md_file.parent / img_path).resolve()
            if absolute_img.exists():
                return f'![{alt_text}]({absolute_img})'
                
            return match.group(0)  # Keep original if not found
            
        # Pattern for markdown images
        pattern = r'!\[([^\]]*)\]\(([^\)]+)\)'
        content = re.sub(pattern, replace_path, content)
        
        return content
    
    def convert_to_pdf(self, md_file):
        """Convert a single markdown file to PDF using Pandoc"""
        output_pdf = self.generate_output_filename(md_file)
        
        # Skip if output already exists (optional)
        if output_pdf.exists():
            if self.verbose:
                print(f"SKIP: {output_pdf.name} already exists")
            self.stats['skipped'] += 1
            return True
            
        try:
            # Read and process markdown content
            with open(md_file, 'r', encoding='utf-8') as f:
                content = f.read()
            
            # Fix image paths
            processed_content = self.fix_image_paths(content, md_file)
            
            # Write temporary processed file
            temp_file = self.output_dir / f"_temp_{md_file.stem}.md"
            with open(temp_file, 'w', encoding='utf-8') as f:
                f.write(processed_content)
            
            # Build Pandoc command
            cmd = [
                'pandoc',
                str(temp_file),
                '-o', str(output_pdf),
                '--pdf-engine=xelatex',
                '-V', 'geometry:margin=1in',
                '-V', 'colorlinks=true',
            ]
            
            # Add syntax highlighting
            cmd.extend(['--highlight-style', 'tango'])
            
            # Handle CJK characters (Chinese, Japanese, Korean)
            cmd.extend(['-V', 'CJKmainfont="Noto Sans CJK SC"'])
            
            # Add custom arguments
            cmd.extend(self.pandoc_args)
            
            if self.verbose:
                print(f"Converting: {md_file.relative_to(self.content_dir)} -> {output_pdf.name}")
                print(f"Command: {' '.join(cmd)}")
            
            # Execute Pandoc
            result = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
            
            # Clean up temp file
            temp_file.unlink()
            
            if result.returncode == 0:
                if self.verbose:
                    print(f"✓ Success: {output_pdf.name}")
                self.stats['success'] += 1
                return True
            else:
                error_msg = f"Pandoc error for {md_file.name}: {result.stderr}"
                self.stats['errors'].append(error_msg)
                self.stats['failed'] += 1
                if self.verbose:
                    print(f"✗ Failed: {md_file.name}")
                return False
                
        except subprocess.TimeoutExpired:
            error_msg = f"Timeout converting {md_file.name}"
            self.stats['errors'].append(error_msg)
            self.stats['failed'] += 1
            return False
        except Exception as e:
            error_msg = f"Exception converting {md_file.name}: {str(e)}"
            self.stats['errors'].append(error_msg)
            self.stats['failed'] += 1
            return False
    
    def convert_all(self, max_workers=None):
        """Convert all found markdown files to PDF"""
        markdown_files = self.find_markdown_files()
        
        if not markdown_files:
            print(f"No markdown files found in {self.content_dir}")
            return
        
        print(f"Found {len(markdown_files)} markdown files")
        
        # Create output directory
        self.output_dir.mkdir(parents=True, exist_ok=True)
        
        # Convert files (sequential by default, can be parallelized)
        if max_workers and max_workers > 1:
            # Parallel conversion
            with ProcessPoolExecutor(max_workers=max_workers) as executor:
                futures = {executor.submit(self.convert_to_pdf, f): f for f in markdown_files}
                for future in as_completed(futures):
                    future.result()  # Trigger any exceptions
        else:
            # Sequential conversion
            for md_file in markdown_files:
                self.convert_to_pdf(md_file)
        
        # Print summary
        self.print_summary()
    
    def print_summary(self):
        """Print conversion statistics"""
        print("\n" + "="*50)
        print("CONVERSION SUMMARY")
        print("="*50)
        print(f"✓ Successful: {self.stats['success']}")
        print(f"✗ Failed: {self.stats['failed']}")
        print(f"- Skipped: {self.stats['skipped']}")
        print(f"Output directory: {self.output_dir}")
        
        if self.stats['errors']:
            print("\nErrors encountered:")
            for error in self.stats['errors'][:10]:  # Show first 10 errors
                print(f"  • {error}")

def main():
    parser = argparse.ArgumentParser(
        description="Convert Hugo markdown files to flattened PDFs"
    )
    parser.add_argument(
        'content_dir',
        help="Path to Hugo content directory (e.g., 'content/posts')"
    )
    parser.add_argument(
        '-o', '--output',
        default=DEFAULT_OUTPUT_DIR,
        help=f"Output directory for PDFs (default: {DEFAULT_OUTPUT_DIR})"
    )
    parser.add_argument(
        '--parallel',
        type=int,
        metavar='N',
        help="Use N parallel workers for conversion"
    )
    parser.add_argument(
        '--pandoc-args',
        nargs='+',
        help="Additional arguments to pass to Pandoc"
    )
    parser.add_argument(
        '-v', '--verbose',
        action='store_true',
        help="Enable verbose output"
    )
    
    args = parser.parse_args()
    
    # Validate content directory
    if not os.path.isdir(args.content_dir):
        print(f"Error: Content directory '{args.content_dir}' does not exist")
        sys.exit(1)
    
    # Create converter and run
    converter = HugoPDFConverter(
        content_dir=args.content_dir,
        output_dir=args.output,
        pandoc_args=args.pandoc_args or [],
        verbose=args.verbose
    )
    
    converter.convert_all(max_workers=args.parallel)

if __name__ == "__main__":
    main()