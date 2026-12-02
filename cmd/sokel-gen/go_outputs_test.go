// Copyright 2026 The Sokel Authors
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGoCodegenRemovesOnlyOwnedObsoleteOutputs(t *testing.T) {
	for _, form := range []string{"manifest", "schema"} {
		t.Run(form, func(t *testing.T) {
			dir, generate, removeDeclaration := goOutputFixture(t, form)
			if err := generate(false); err != nil {
				t.Fatal(err)
			}
			credential := filepath.Join(dir, "zz_credential.go")
			old, err := os.ReadFile(credential)
			if err != nil {
				t.Fatal(err)
			}
			const handwritten = "package main\n"
			manual := filepath.Join(dir, "zz_auth.go")
			writeFixtureFile(t, manual, handwritten)
			removeDeclaration()

			if err := generate(true); err == nil || !strings.Contains(err.Error(), "zz_credential.go is obsolete") {
				t.Fatalf("check must identify the obsolete credential file, got %v", err)
			}
			if got, err := os.ReadFile(credential); err != nil || string(got) != string(old) {
				t.Fatalf("check changed the obsolete output: %v", err)
			}
			if err := generate(false); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Lstat(credential); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("generate did not remove the obsolete output: %v", err)
			}
			if got, err := os.ReadFile(manual); err != nil || string(got) != handwritten {
				t.Fatalf("generate changed the hand-written file: %q, %v", got, err)
			}
			if err := generate(true); err != nil {
				t.Fatalf("check after regeneration: %v", err)
			}
		})
	}
}

func TestGoManifestCheckLeavesMissingOutputDirectoryUntouched(t *testing.T) {
	dir := t.TempDir()
	manifest := filepath.Join(dir, "manifest.yml")
	writeFixtureFile(t, manifest, testGoManifest+"codegen:\n  - {lang: go, out: nested/go}\n")

	if err := generateManifest(manifest, true, true, ""); err == nil || !strings.Contains(err.Error(), "zz_types.go does not exist") {
		t.Fatalf("check must report the missing file, got %v", err)
	}
	if _, err := os.Lstat(filepath.Join(dir, "nested")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("check created the output directory: %v", err)
	}
}

func TestGoManifestGenerateProtectsExistingOutput(t *testing.T) {
	dir := t.TempDir()
	manifest := filepath.Join(dir, "manifest.yml")
	writeFixtureFile(t, manifest, testGoManifest+"codegen: {lang: go}\n")
	const handwritten = "package main\n"
	output := filepath.Join(dir, "zz_types.go")
	writeFixtureFile(t, output, handwritten)

	if err := generateManifest(manifest, false, true, ""); err == nil || !strings.Contains(err.Error(), "zz_types.go") {
		t.Fatalf("generate must report the collision, got %v", err)
	}
	if got, err := os.ReadFile(output); err != nil || string(got) != handwritten {
		t.Fatalf("generate overwrote the hand-written file: %q, %v", got, err)
	}
	if _, err := os.Lstat(filepath.Join(dir, "zz_register.go")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("generate wrote another output before checking the collision: %v", err)
	}
}

const testGoManifest = `plugin:
  name: demo
operations:
  - id: hello
    label: Hello
`

func goOutputFixture(t *testing.T, form string) (dir string, generate func(bool) error, removeDeclaration func()) {
	t.Helper()
	dir = t.TempDir()
	if form == "manifest" {
		manifest := filepath.Join(dir, "manifest.yml")
		base := testGoManifest + "codegen: {lang: go}\n"
		writeFixtureFile(t, manifest, base+"credential:\n  fields:\n    - {name: account, type: text}\n")
		return dir, func(check bool) error { return generateManifest(manifest, check, true, "") },
			func() { writeFixtureFile(t, manifest, base) }
	}

	const sdkModule = "github.com/sokel-dev/sokel-plugin-sdk"
	sdkDir, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	writeFixtureFile(t, filepath.Join(dir, "go.mod"), "module demo\n\ngo 1.23.0\n\nrequire "+sdkModule+" v0.0.0\nreplace "+sdkModule+" => \""+filepath.ToSlash(sdkDir)+"\"\n")
	schemaDir := filepath.Join(dir, "schema")
	if err := os.Mkdir(schemaDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeFixtureFile(t, filepath.Join(schemaDir, "schema.go"), `package schema
import "github.com/sokel-dev/sokel-plugin-sdk/contract"
type Hello struct{}
func (Hello) Meta() contract.Meta { return contract.Meta{ID: "hello"} }
func (Hello) Inputs() []contract.FieldSpec { return nil }
func (Hello) Outputs() []contract.FieldSpec { return nil }
`)
	credential := filepath.Join(schemaDir, "credential.go")
	writeFixtureFile(t, credential, `package schema
import "github.com/sokel-dev/sokel-plugin-sdk/contract"
import "github.com/sokel-dev/sokel-plugin-sdk/contract/field"
type Cred struct{}
func (Cred) CredentialFields() []contract.FieldSpec { return []contract.FieldSpec{field.Text("account")} }
`)
	return dir, func(check bool) error { return generateOne(dir, "schema", check, true) }, func() {
		if err := os.Remove(credential); err != nil {
			t.Fatal(err)
		}
	}
}

func writeFixtureFile(t *testing.T, path, contents string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(contents), 0o644); err != nil {
		t.Fatal(err)
	}
}
