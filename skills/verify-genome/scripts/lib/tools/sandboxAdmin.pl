#!/usr/bin/env perl
# Creates, drops and lists sandbox databases, connected to the postgres maintenance database with the
# login of $GUS_HOME/config/gus.config. Errors are one `sandboxAdmin: ` line that never holds the dsn or login.
use strict;
use warnings;

my $SANDBOX_NAME = qr/\A[a-z][a-z0-9_]*_sbx_[a-z0-9_]*_[0-9a-f]{8}\z/;
my $IDENTIFIER = qr/\A[A-Za-z_][A-Za-z0-9_]{0,62}\z/;

sub fail { die 'sandboxAdmin: ' . join('', @_) =~ s/\s+/ /gr =~ s/\s+\z//r . "\n" }

sub loadModule {
  my ($module) = @_;
  (my $file = "$module.pm") =~ s{::}{/}g;
  eval { require $file; 1 } or fail("the image cannot load $module");
}

sub checkName {
  my ($name) = @_;
  fail("$name is not a sandbox name") unless defined $name && length($name) <= 63 && $name =~ $SANDBOX_NAME;
  return $name;
}

sub checkTemplate {
  my ($name) = @_;
  fail('the template is not a plain identifier') unless defined $name && $name =~ $IDENTIFIER;
  return $name;
}

sub maintenanceDsn {
  my ($dsn) = @_;
  fail("the gus.config dbiDsn has no dbname=") unless defined $dsn && $dsn =~ /(?:\A|[:;])dbname=/;
  return $dsn =~ s/((?:\A|[:;])dbname=)[^;]*/$1postgres/r;
}

sub decodeComment {
  my ($text) = @_;
  return undef unless defined $text;
  loadModule('JSON::PP');
  my $comment = eval { JSON::PP->new->decode($text) };
  return ref $comment eq 'HASH' && ($comment->{curator} // '') eq 'sandbox' ? $comment : undef;
}

sub connectMaintenance {
  fail('GUS_HOME is not set') unless $ENV{GUS_HOME};
  unshift @INC, "$ENV{GUS_HOME}/lib/perl";
  loadModule('DBI');
  loadModule('GUS::Supported::GusConfig');
  my $config = eval { GUS::Supported::GusConfig->new() } or fail('could not read the mounted gus.config');
  my $dsn = maintenanceDsn($config->getDbiDsn());
  my $dbh = eval {
    DBI->connect($dsn, $config->getDatabaseLogin(), $config->getDatabasePassword(),
      { RaiseError => 1, PrintError => 0, AutoCommit => 1 });
  };
  fail("the database refused the connection; check the sandbox gus.config's server and login") unless $dbh;
  return $dbh;
}

sub comment {
  my ($dbh, $name) = @_;
  my ($exists, $text) = $dbh->selectrow_array(
    q{SELECT 1, shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = ?}, undef, $name);
  return ($exists, $text);
}

sub sessions {
  my ($dbh, $name) = @_;
  my ($count) = $dbh->selectrow_array(
    q{SELECT count(*) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()}, undef, $name);
  return $count;
}

sub isTemplate {
  my ($dbh, $template) = @_;
  my ($flag) = $dbh->selectrow_array(q{SELECT datistemplate FROM pg_database WHERE datname = ?}, undef, $template);
  print defined $flag ? ($flag ? 't' : 'f') : 'missing', "\n";
}

sub create {
  my ($dbh, $name, $template, $commentJson) = @_;
  fail('the comment is not sandbox JSON') unless decodeComment($commentJson);
  my $open = sessions($dbh, $template);
  fail("template $template has $open open session(s)") if $open;
  $dbh->do(sprintf('CREATE DATABASE %s TEMPLATE %s', $dbh->quote_identifier($name), $dbh->quote_identifier($template)));
  my $commented = eval {
    $dbh->do(sprintf('COMMENT ON DATABASE %s IS %s', $dbh->quote_identifier($name), $dbh->quote($commentJson)));
    1;
  };
  return if $commented;
  my $reason = $dbh->errstr // 'unknown error';
  $dbh->do(sprintf('DROP DATABASE IF EXISTS %s', $dbh->quote_identifier($name)));
  fail("could not comment on $name, so it was dropped: $reason");
}

sub drop {
  my ($dbh, $name, $proposalId) = @_;
  my ($exists, $text) = comment($dbh, $name);
  if (!$exists) {
    print "absent\n";
    return;
  }
  my $comment = decodeComment($text);
  fail("$name is not the sandbox of $proposalId; its comment does not name that proposal")
    unless $comment && defined $comment->{proposalId} && $comment->{proposalId} eq $proposalId;
  my $connected = sessions($dbh, $name);
  fail("$connected session(s) connected to $name") if $connected;
  $dbh->do(sprintf('DROP DATABASE IF EXISTS %s', $dbh->quote_identifier($name)));
  print "dropped\n";
}

sub list {
  my ($dbh) = @_;
  my $rows = $dbh->selectall_arrayref(
    q{SELECT datname, shobj_description(oid, 'pg_database') FROM pg_database ORDER BY datname});
  loadModule('JSON::PP');
  my $json = JSON::PP->new->canonical;
  for my $row (@$rows) {
    my $comment = decodeComment($row->[1]);
    print "$row->[0]\t", $json->encode($comment), "\n" if $comment;
  }
}

my %ACTIONS = (
  istemplate => { argc => 1, check => sub { checkTemplate($_[0]) }, run => \&isTemplate },
  create => { argc => 3, check => sub { checkName($_[0]); checkTemplate($_[1]) }, run => \&create },
  drop => { argc => 2, check => sub { checkName($_[0]) }, run => \&drop },
  list => { argc => 0, check => sub { }, run => \&list },
);

sub main {
  my ($action, @args) = @ARGV;
  my $spec = $ACTIONS{$action // ''} or fail('unknown action ', $action // '(none)');
  fail("$action takes $spec->{argc} argument(s)") unless @args == $spec->{argc};
  $spec->{check}->(@args);
  # Anything not raised by fail() could hold the dsn or login, so it becomes a fixed line.
  eval { runAction($action, $spec, @args); 1 } or do {
    my $error = $@;
    die $error if $error =~ /\AsandboxAdmin: /;
    fail("$action failed unexpectedly");
  };
}

sub runAction {
  my ($action, $spec, @args) = @_;
  my $dbh = connectMaintenance();
  eval { $spec->{run}->($dbh, @args); 1 } or do {
    my $error = $@;
    die $error if $error =~ /\AsandboxAdmin: /;
    fail("$action failed: ", $dbh->errstr // 'unknown error');
  };
  $dbh->disconnect();
}

main() unless caller;
1;
